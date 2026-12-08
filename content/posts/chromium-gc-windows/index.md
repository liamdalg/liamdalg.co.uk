---
title: "Chrome GC Moves DOM Elements Between Windows"
date: 2026-12-08
tags: ["chromium", "javascript"]
---

It's widely known that checks such as `instanceof` [are not safe to use across iframe and popup boundaries](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/instanceof#instanceof_and_multiple_realms):

> `[] instanceof window.frames[0].Array` will return `false`, because
> `Array.prototype !== window.frames[0].Array.prototype` and arrays in the
> current realm inherit from the former.  
> [...]  
> For example, to check if a `Node` is an `SVGElement` in a different context,
> you can use `myNode instanceof myNode.ownerDocument.defaultView.SVGElement`.

This is because each window (more generally, realm) has its own global scope, so
`Array` from one realm is **not** the same as `Array` from another.

But did you know that DOM wrappers (`Node`, `HTMLElement`, `Element` and co.)
may move between realms depending on what they were last accessed through and
the type and timing of the GC? As a consequence, you can change site behaviour
based on the GC.

As usual with these posts, I only speak for "Chromium-flavoured" browsers which
use V8.

## Demo

We can demonstrate this and show that MDN's `myNode instanceof
myNode.ownerDocument.defaultView.SVGElement` recommendation returns inconsistent
results!

The gist is, with a parent page and an iframe:

1. Create an `h1` element in the parent page, and don't keep a reference to it.
2. Append the `h1` element to the `iframe`'s DOM.
3. Look the `h1` up through the `iframe`'s document, and check
   `h1 instanceof h1.ownerDocument.defaultView.HTMLElement`.
4. Trigger a GC.
5. Look up the `h1` and check `instanceof` again.

When running the demo below in Chromium with a GC, you _should_ see that the `instanceof`
check flips from `false` to `true` after the GC runs.

{{< demo src="demos/chromium-gc-instanceof.html" collapse=true />}}

For those of you not running a Chromium-flavoured browser, the behaviour is as
follows:

```js
// with GC
h1 instanceof h1.ownerDocument.defaultView.HTMLElement === false
GC ran: true
h1 instanceof h1.ownerDocument.defaultView.HTMLElement === true

// without GC
h1 instanceof h1.ownerDocument.defaultView.HTMLElement === false
Skipped GC
GC ran: false
h1 instanceof h1.ownerDocument.defaultView.HTMLElement === false
```

I expected the demo to return `false, false` as the element was created by the
page. Indeed, this is the case in Firefox and Safari, but in Chrome, it's not.

## Under The Hood

> [!TIP]
> For a much deeper dive, I recommend reading Chrome's [Design of V8
> Bindings](https://chromium.googlesource.com/chromium/src/+/main/third_party/blink/renderer/bindings/core/v8/V8BindingDesign.md)
> documentation.

To find out what's going on, we need to dig into what DOM wrappers (`Node`,
`Element`, `HTMLElement`, etc.) and realms actually are.

### Wrappers

Consider the following very simple document.

```html
<div>
  <h1>Hello World</h1>
  <p>Bottom Text</p>
</div>
```

Blink, Chromium's rendering engine, stores this as a tree of nodes in C++. The tree
looks something like this, where reading the HTML top to bottom is equivalent to
a left-to-right depth-first search:

{{< diagram src="diagrams/chromium-gc-dom-tree.svg" >}}

Running `document.querySelector('h1')` doesn't give a direct handle to Blink's
C++ `HTMLHeadingElement` object. Rather, it returns a reference to a JavaScript
"proxy" `HTMLHeadingElement` object, which in turn references Blink's object.

This JavaScript object is called a **DOM wrapper**. It is an ordinary JavaScript
object whose built-in DOM methods and properties (like `setAttribute` or
`textContent`) read and write the underlying C++ object, but everything else
(like expandos and prototype modifications) only exists on the JavaScript side.

{{< diagram src="diagrams/chromium-gc-wrappers.svg" >}}

When you run `instanceof`, you're checking a property of the JavaScript object,
the prototype, rather than anything about the underlying Blink object.
`instanceof` walks the prototype chain for the given object and returns `true`
if any of the objects in the chain match the provided prototype. In other words,
`h1 instanceof HTMLHeadingElement` checks:

```js
h1.__proto__ === HTMLHeadingElement.prototype;
h1.__proto__.__proto__ === HTMLHeadingElement.prototype;
h1.__proto__.__proto__.__proto__ === HTMLHeadingElement.prototype;
// etc.
```

### Realms and Worlds

But where do `h1`'s prototype chain and its other JavaScript built-ins like
`toString` actually come from? They come from the **realm** in which the
JavaScript object was constructed. As the Chromium docs put it:

> A context [or realm] is a concept of a global variable scope in V8. Roughly
> speaking, one window object corresponds to one context.

So each `window` (frame or page) has its own _realm_, and therefore its own set
of built-ins. Since the wrapper is constructed within a realm, it is built using
that realm's particular built-ins, such as `HTMLElement` and
`HTMLHeadingElement`.

{{< diagram src="diagrams/chromium-gc-realms.svg" >}}

This explains why `instanceof` and friends behave differently cross-realm. The
prototypes used to construct the DOM wrapper _are not the same objects_, meaning
our `__proto__ === HTMLHeadingElement.prototype` check can never return `true`.

Furthermore, because DOM wrappers are _wrappers_ and not the underlying Blink
object itself, multiple wrappers to the _same_ Blink object may exist at one
time. Blink separates wrappers between **worlds**. Typically only a single world
exists per page or frame, but Chrome extensions may use their own separate
"isolated worlds" with their own isolated DOM wrappers.

With the same `h1` element and two Chrome extensions running, where each world
runs `document.querySelector('h1')`, the relationship looks something like this:

{{< diagram src="diagrams/chromium-gc-isolated-worlds.svg" >}}

All three wrappers are pointing to the same underlying Blink object, but the
wrappers themselves are exclusive to each world. Setting an expando like
`h1.myCoolProperty = 5` or modifying the prototype with `h1.__proto__ = foo` in
the main world is _not_ visible to the other worlds and vice versa.

Same-site frames complicate things a little, as they share a _world_ with the
page, whilst cross-site iframes do not. A page containing a same-site iframe, a
cross-site iframe, and one isolated world looks like this:

{{< diagram src="diagrams/chromium-gc-worlds.svg" >}}

> [!NOTE]
> Strictly, a world is shared by all the frames in the same process, and [Site
> Isolation](https://chromium.googlesource.com/chromium/src/+/main/docs/process_model_and_site_isolation.md)
> normally keeps cross-site frames in separate processes.
>
> Note that this is by _site_, which is [looser than
> _origin_](https://web.dev/articles/same-site-same-origin).

In summary, worlds are a means to separate DOM wrappers, and realms are the
JavaScript contexts where your code runs and wrappers are constructed.

Same-**origin** frames (typically iframes loaded from the same origin or popups
on `about:blank`) share a world, have separate realms, _and_ may manipulate each
other's DOM. This presents the case where a wrapper created in one realm can end
up attached to another realm's document:

```js
const frame = document.querySelector("iframe");
const div = document.createElement("div");
frame.contentDocument.body.appendChild(div);

div instanceof HTMLElement; // true
div instanceof frame.contentWindow.HTMLElement; // false
```

The Blink node for `div` now lives in the iframe's document, but its wrapper was
created in the page's realm, so its prototype chain contains the page's
`HTMLElement.prototype` rather than `frame.contentWindow.HTMLElement.prototype`.

Now, imagine we're in the iframe's realm, and we also run this immediately after:

```js
const div = document.querySelector("div");
div instanceof HTMLElement; // false
div instanceof window.parent.HTMLElement; // true
```

You might wonder why this returns `false, true` rather than the other way
around. Shouldn't the iframe make a _new_ DOM wrapper in its own realm and
return `true` for `div instanceof HTMLElement`?

### Constructing Wrappers

The answer is: it can't, because only a **single** DOM wrapper to a Blink node
may exist per world at any given time. Blink creates DOM wrappers lazily when
requested and keeps track of existing ones per world. This is easily visible in
the Blink code which returns V8 DOM wrappers for a node
([`script_wrappable.cc`](https://chromium.googlesource.com/chromium/src/+/3d40811d9584a11bced32d48cd63c5a13c5aa8a0/third_party/blink/renderer/platform/bindings/script_wrappable.cc#31)),
code comments mine:

```cpp {linenostart=31 hl_lines=["6-8","11-13"]}
v8::Local<v8::Value> ScriptWrappable::ToV8(
    v8::Isolate* isolate,
    v8::Local<v8::Object> creation_context_object) {
  v8::Local<v8::Object> wrapper;
  // check the current world's storage for an existing wrapper and return it if so
  if (DOMDataStore::GetWrapper(isolate, this).ToLocal(&wrapper)) [[likely]] {
    return wrapper;
  }
  CHECK(!creation_context_object.IsEmpty());
  // otherwise, create a new wrapper in the realm creation_context_object belongs to
  ScriptState* script_state =
      ScriptState::ForRelevantRealm(isolate, creation_context_object);
  return Wrap(script_state);
}
```

If a wrapper already exists for a Blink node inside the current world, the
existing one is returned instead of creating a new one. This ensures that
changes to DOM wrappers aren't lost when interacting with the same Blink node in
different places, so that wrappers behave as if they really are the underlying
node. Chromium's [Design of V8
Bindings](https://chromium.googlesource.com/chromium/src/+/3d40811d9584a11bced32d48cd63c5a13c5aa8a0/third_party/blink/renderer/bindings/core/v8/V8BindingDesign.md#dom-wrappers-and-worlds)
states this explicitly (emphasis mine):

> For compatibility reasons, we need to make sure that the same DOM wrapper is
> returned to JavaScript as long as the underlying C++ DOM object is alive. **We
> should not return different DOM wrappers for the same C++ DOM object**.

```js
function addSecret() {
  const div = document.querySelector("div");
  div.secret = 100;
}

function checkSecret() {
  const div = document.querySelector("div");
  return div.secret;
}

addSecret();
checkSecret(); // 100
```

If `checkSecret` were allowed to make its own DOM wrapper, then `secret` would
not be visible, as it lives on the DOM wrapper rather than the underlying Blink
node.

Since DOM wrappers are separate from Blink nodes, are only created when
JavaScript first needs them, and use the built-ins from the realm they're
constructed in, this points to something subtle about when `instanceof` "fails"
cross-realm. `h1 instanceof HTMLHeadingElement` returns `false` not when the
underlying _Blink node_ was created from a different realm, but when the _DOM
wrapper_ was created in a different realm. This difference sounds minor, but it
becomes important when creating elements without DOM wrappers.

```js
const section = document.createElement("section");
section.innerHTML = "<h1>Hello World</h1>";
frame.contentDocument.body.appendChild(section);
```

This creates a DOM wrapper for the `section` element but not the `h1`, because
the underlying Blink node is created by the `innerHTML` setter rather than a
JavaScript API that returns DOM wrappers, like `createElement`. In other words,
we never created a reference to an `HTMLHeadingElement` object. So, if we now
call `instanceof` inside the frame on the `h1`, we get the opposite result, as
the frame is now "allowed" to make a new wrapper for the `h1`:

```js
const h1 = document.querySelector("h1");
h1 instanceof HTMLHeadingElement; // true
h1 instanceof window.parent.HTMLHeadingElement; // false
```

What makes Blink choose the iframe's realm when creating the new wrapper? Is it
simply because we're executing within the iframe's realm?

**No**. It actually depends on the realm of the object you access the node
_through_. For example, calling `document.querySelector` uses the realm that
`document` belongs to. In the Blink code snippet above, this is the
`creation_context_object`.

This means that when we try to interact with the `h1` element, _how_ we first do
so dictates the realm in which the DOM wrapper is created. Taking each of these
lines as a separate first access:

```js
section.querySelector("h1"); // page's realm: `section` was created by the page
section.firstChild; // page's realm: same again
frame.contentDocument.querySelector("h1"); // iframe's realm: we're accessing via the iframe's document
frame.contentDocument.body.querySelector("h1"); // iframe's realm: same again
```

We can construct the wrapper for the `h1` from either the page or frame's realm,
and this is without moving realms ourselves.

## Garbage Collector

> [!TIP]
> Again, for a much deeper dive, read the [V8
> Blog](https://v8.dev/blog/trash-talk) and watch the accompanying video!

Now that we know how DOM wrappers can end up belonging to the page or iframe's
realm, the garbage collector can finally step in. Although Blink keeps track of
DOM wrappers, it does not hang onto them forever.

### Dropping Wrappers

If a DOM wrapper is no longer referenced and **unmodified**, then V8's garbage
collector may drop it during a GC cycle. The exact mechanics of what it means to
be modified are defined by
[`JSObject::IsUnmodifiedApiObject`](https://chromium.googlesource.com/v8/v8/+/c7bbcfd0821858c5ab74588c71dc73e94a5a81c2/src/objects/js-objects.cc#3006),
but you can think of it as any change to the DOM wrapper that does not affect
the underlying Blink node. This encompasses expandos, prototype changes, or even
it being a member of a `Map`. Essentially, anything that could cause a change in
program behaviour if the wrapper disappeared.

> [!NOTE]
> This behaviour can be disabled with `--js-flags=--no-reclaim-unmodified-wrappers`

Once a wrapper has been dropped, Blink is back to having no wrapper for that
node, and it does _not_ remember which realm the old one was created in. This
means that a Blink node which has never had a wrapper and one that had its DOM
wrapper garbage collected behave the same, and Blink has to again pick a realm
to construct the wrapper in.

If the realm that the node was accessed through differs from the realm of the
original wrapper, then Blink has seemingly violated the rule from before that
"we should not return different DOM wrappers for the same C++ DOM object".

### Minor vs. Major

But not all GCs are created equal! V8's GC is generational, meaning that the
heap is split into two regions (called generations): **young** and **old**. The
**young** generation is split into two sub-generations called **nursery** and
**intermediate**, where brand new objects start in the nursery.

{{< diagram src="diagrams/chromium-gc-generations.svg"
    caption="Adapted from [Trash talk: the Orinoco garbage collector](https://v8.dev/blog/trash-talk)." >}}

The GC itself may run a **minor** or **major** phase, which affects each
generation differently. Firstly, minor GCs may only collect objects in the young
generation, and objects that survive move into the next generation until they
reach the old generation. Secondly, major GCs may collect objects in any
generation, and objects that survive are immediately moved into the old
generation. Therefore, an object which survives either a major GC _or_ two minor
GCs can only be collected by a major GC afterwards, as it now lives in the old
generation.

Interestingly, DOM wrappers may only be collected in one of two scenarios
(assuming the wrapper is no longer referenced):

1. During a **minor** GC, if the wrapper is in the **young** generation and
   unmodified.
2. During a **major** GC, if its Blink node no longer exists.

This means that a **minor** GC may "move" a DOM wrapper between realms, but a
**major** GC or **two minor** GCs will fix the realm permanently, as it will be
moved into the old generation, until the backing node is destroyed!

So now, we can say that the GC that ran in the demo must have been a minor GC,
and the subsequent DOM wrapper must have been accessed through the iframe's
realm.

## In Practice

Where are you likely to run into any of this in practice? Honestly, not very
often, because all of the following must be true:

1. The page must have access to the iframe or popup. That is, they must be same-origin.
1. An element is accessed across multiple realms.
1. The element's wrapper must be unmodified.
1. No realm holds a _long-term_ reference to the element wrapper.
1. A _minor_ GC runs in between each access across multiple realms.
1. A _major_ GC has not run since the last access.
1. Your code runs something that depends on the realm's context, such as
   `instanceof`.

That sounds like a lot. One place that you're likely to run into this is browser
automation, which is where I discovered this behaviour. I had some code which
looked approximately like this (vastly simplified) to extract all the inputs in
a form:

```ts
type FormInput = {
  tag: string;
  value: string;
};

const inputs = [];
const form = document.querySelector("form");
for (const el of form.elements) {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    inputs.push({
      tag: el.localName,
      value: el.value,
    });
  }
}
```

I noticed that some elements were missing from some automated popup tests after
a refactor. The refactor had slightly changed some timings, which meant we were
executing before the GC had cleaned up DOM wrappers owned by the parent page.

Surprisingly, there's no neat way around this that appeases TypeScript.
Checking for even an `HTMLElement` safely out of `querySelector` looks like this:

```ts
// option 1: use assertions to avoid the issue entirely
const element = document.querySelector<HTMLElement>(".some-input");

// option 2: check the namespaceURI (yes, really)
const isHTMLElement = (e: Element): e is HTMLElement =>
  e.namespaceURI === "http://www.w3.org/1999/xhtml";
```

Checking for particular element types is just as finicky, depending on whether
you want to use a type assertion function.

```ts
// option 1: use assertions to avoid the issue entirely
const element = document.querySelector<HTMLInputElement>(".some-input");

// for unions this doesn't work for values other than the intersection
// so option 2: read localName
const element = document.querySelector(".some-input");
if (element?.localName === "input") {
  const inputElement = element as HTMLInputElement;
  inputElement.value = "foo";
} else if (element?.localName === "textarea") {
  const areaElement = element as HTMLTextAreaElement;
  areaElement.wrap = "soft";
} else {
  // etc.
}

// option 3: write a helper to make option 2 automatically type-narrow
const isTag = <K extends keyof HTMLElementTagNameMap>(
  e: Element | null,
  tag: K,
): e is HTMLElementTagNameMap[K] =>
  e !== null && isHTMLElement(e) && e.localName === tag;

const element = document.querySelector(".some-input");
if (isTag(element, "input")) {
  element.value = "foo";
} else if (isTag(element, "textarea")) {
  element.wrap = "soft";
} else {
  // etc.
}
```

Is this a bug? I think so, and so does Chromium, but it's [marked as won't
fix](https://issues.chromium.org/issues/41430496).

> This is a known issue that Blink creates a V8 wrapper for a DOM object when
> it's first accessed from JS, and the realm is determined NOT based on the
> document tree to which the DOM object belongs.  
> [...]  
> Considering that not all objects are associated with window, an object can be
> moved from one window to another window, and V8 Scavenge GC collects V8 wrappers
> for the sake of memory efficiency, it's not trivial how we could fix this issue
> (and the issue lives for a really long time). I think that this issue exists
> since the beginning of Chromium.

For some more reading, the W3C [considered changing an element's prototype when
it's moved to another
document](https://www.w3.org/Bugs/Public/show_bug.cgi?id=20567) back in 2013,
but eventually decided against it.

So, in summary, don't trust `instanceof` or anything that only interacts with
the DOM wrapper side! `instanceof` tells you where the current wrapper
was created, and this is heavily dependent on the garbage collector.

## Bonus: GC-Dependent Clicks

As a bonus, we can put everything together into a more complex demo that changes
the behaviour of the site itself. This is a little bit of a contrived example,
but it's fun because it completely changes the behaviour of a click handler!

1. Clicking `Start` creates an iframe containing a single button. The button
   has a click handler which reads the owning `window` and updates the click
   count in that context.
2. To move the button wrapper into the page context, click `1. Minor GC` then
   `2. Look up from page`.
3. To move the button wrapper into the iframe context, click `1. Minor GC` then
   `2. Look up from iframe`.
4. Clicking `Major GC` (if available) at any point will fix the owning context
   forever. Chrome also runs major GCs by itself, so if the button stops moving,
   click `Start` again for a fresh one.

{{< demo src="demos/chromium-gc-windows.html" collapse=true />}}
