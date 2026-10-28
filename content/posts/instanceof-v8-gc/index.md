---
title: "instanceof Behaves Differently Depending on the GC"
date: 2026-10-26T23:04:17Z
tags: ["chromium", "javascript"]
draft: true
---

It's widely known that [instanceof is not safe to use between
realms](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/instanceof#instanceof_and_multiple_realms),
that is, across iframe and popup boundaries.

> `[] instanceof window.frames[0].Array` will return `false`, because
> `Array.prototype !== window.frames[0].Array.prototype` and arrays in the
> current realm inherit from the former.

But did you know that this behaviour is **unpredictable** and depends on the
GC? As usual with these posts, I only speak for "Chromium-flavoured" browsers
which use V8.

## Demo

We can show this in action with a short script. The gist is, with a parent page
and an iframe:

1. Create an `h1` element in the parent page, which we lose the reference to.
2. Append the `h1` element to the `iframe`'s DOM.
3. Check `h1 instanceof HTMLElement` in the `iframe`'s context.
4. Trigger a GC.
5. Again, check `h1 instanceof HTMLElement` in the `iframe`'s context.

When running the demo below in Chromium, you _should_ see that the `instanceof`
check flips from `false` to `true` after the GC runs.

{{< demo >}}

<p class="notice" id="no-gc" hidden>For more reliable results, re-launch Chrome with <code>--js-flags=--expose-gc</code>.
Without it, the demo has to allocate memory and hope a GC runs.</p>
<button id="run">Run</button>

<iframe id="demo-iframe" srcdoc='<link rel="stylesheet" href="/css/main.css"><body style="padding: 0 1rem">'></iframe>

<script type="module">
  if (typeof gc === 'undefined') {
    document.querySelector('#no-gc').hidden = false;
  }

  document.querySelector('#run').addEventListener('click', async () => {
    const iframe = document.querySelector('#demo-iframe');

    // clear the demo and match the site's theme
    iframe.contentDocument.body.replaceChildren();
    iframe.contentDocument.documentElement.className = document.documentElement.className;

    // create the element inside a function so we lose the handle to it
    const create = () => {
      const h1 = document.createElement('h1');
      h1.innerText = 'Appending some demo text...';
      h1.setAttribute('foo', 'bar');
      iframe.contentDocument.body.appendChild(h1);
    };

    // WeakRefs don't prevent the target from being GC'd, so if ref disappears we know the GC ran
    const ref = new WeakRef({});
    create();

    // using `eval` here means we check in the iframe's context
    const check = () => iframe.contentWindow.eval('const f = document.querySelector("h1"); String(f instanceof HTMLElement) + " " + f.getAttribute("foo")');
    const appendMessage = (msg) => {
      const h2 = document.createElement('h2');
      h2.innerText = msg;
      iframe.contentDocument.body.appendChild(h2);
    };

    appendMessage(`h1 instanceof HTMLElement: ${check()}`);

    // a new WeakRef's target can't be collected until the next task, so await a dummy timeout
    await new Promise((resolve) => setTimeout(resolve));

    if (typeof gc !== 'undefined') {
      // if running with GC on, just run it!
      gc({ type: 'minor' });
      appendMessage('Executed GC');
    } else {
      // otherwise, do some work and log the result
      let answer = 0;
      for (let i = 0; i < 10_000_000; i++) { answer += i * Math.random(); }
      console.log(answer);
    }

    appendMessage(`GC ran: ${ref.deref() === undefined}`);
    appendMessage(`h1 instanceof HTMLElement: ${check()}`);
  });
</script>

{{< /demo >}}

You might think this is a contrived example, but I did run into this! Code that
was reliably returning `false` for `x instanceof HTMLElement` in popup pages
suddenly started returning `true` and I could not figure out why.

## instanceof

To figure out what's going on, we first need to look at `instanceof` itself.
You'll commonly see code like this, particularly in TypeScript:

```ts
declare function doSomething(): unknown[] | CustomType;

const result = doSomething();
if (result instanceof Array) {
  // TypeScript narrows to Array, so we can use Array fields
  console.log(result.map((x) => foo(x)));
} else if (result instanceof CustomType) {
  // TypeScript narrows to CustomType
  console.log(result.myCustomField);
}
```

So it's a bit like a built-in type guard when used with TypeScript. But
what does it do under the hood?

Unlike most other object-oriented languages, JavaScript is _not_ class-based, it
is _prototype_-based. In class-based languages there are classes, and we create
instances (objects) from this class definition. In prototype-based languages,
there are _only_ objects. Creating a new object or "instance" of something means
deriving it from another object called its prototype. Every object in
JavaScript has a prototype which is another object or `null`. Since prototypes themselves
have prototypes, this creates something called a _prototype-chain_[^protochain], which is
similar to an inheritance chain.

Take, for example, this object:

```js
const obj = {
  doSomething() {
    return 5;
  },
};
```

We can still call `obj.toString()` or `obj.valueOf()`, even though we didn't
define them. These methods come from the prototype chain. When you call
`obj.foo()`, it checks the object itself for `foo`, then walks one step up the
prototype chain, checks for `foo`, then the next step in the chain, and so on,
until we reach the `null` prototype.

`obj.__proto__` stores the prototype that this object "inherits" from _now_
(note that this can be re-assigned at any time).

> [!NOTE]
> `__proto__` is a legacy accessor, kept around for compatibility with old code.
> The standard way to read an object's prototype is `Object.getPrototypeOf(obj)`
> (and `Object.setPrototypeOf` to change it), so I'll use that from here on.

So where does an object's prototype come from?

Regular functions (and classes, which we'll get to) have a `prototype`
property. It holds an object, and on its own it doesn't do anything. It matters
when you call the function with `new`[^new]: `new X()` creates a new object and sets
its prototype to `X.prototype`:

```js
function X() {}
const x = new X();
Object.getPrototypeOf(x) === X.prototype; // true
```

The naming is confusing: `X.prototype` is _not_ `X`'s own prototype. It's the
prototype that objects created by `new X()` will get.

So creating custom objects means defining functions, and then setting values on
`prototype` to define members and methods:

```js
function Animal(name) {
  this.name = name;
}
Animal.prototype.getName = function () {
  return this.name;
};

const dog = new Animal("jeremy");
dog.getName(); // returns jeremy
Object.getPrototypeOf(dog) === Animal.prototype; // true
```

`class` syntax is basically sugar over this construction.

```js
class Animal {
  constructor(name) {
    this.name = name;
  }
  getName() {
    return this.name;
  }
}

const dog = new Animal("jeremy");
dog.getName(); // returns jeremy
Object.getPrototypeOf(dog) === Animal.prototype; // true
```

So, finally we can say: all `x instanceof Array` does is walk over the
prototype-chain for an object, and ask "is `Array.prototype` in the chain?". You
could re-implement a simple version of `instanceof` yourself with:

```js
function isInstance(obj, type) {
  let proto = Object.getPrototypeOf(obj);
  while (proto !== null) {
    if (proto === type.prototype) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

isInstance([], Array); // true
```

> [!NOTE]
> This prototype-walking can be overridden by defining the static
> `[Symbol.hasInstance]`[^hasinstance] method. The behaviour outlined above is the default
> provided by `Function.prototype[Symbol.hasInstance]`.

Using this knowledge, it becomes clear why using `instanceof` across realms is
not safe. Because each realm gets its own `Array.prototype`, they are not the
same object across realms, and the equality check `proto === type.prototype`
cannot return true.

```js
const frame = document.querySelector("iframe");
Array.prototype === frame.contentWindow.Array.prototype; // false

[] instanceof Array; // true
[] instanceof frame.contentWindow.Array; // false
```

`instanceof` relying on prototype chains is why static methods such as
`Array.isArray`[^isarray] and `Error.isError`[^iserror] (a recent addition!) exist. They inspect the internal type and as
such can be used across realms and aren't fooled by overwritten prototypes.

## V8 Wrappers

## Takeaways

Obviously, the answer to this is "don't use `instanceof` when you're potentially
operating between realms". However, it's easy to forget when writing
browser-side code in TypeScript as it's common to narrow types with it, leading
to code like:

```ts
const element = document.querySelector(".some-input");
if (element instanceof HTMLInputElement) {
} else if (element instanceof HTMLTextAreaElement) {
} else {
}
```

So how do we appease TypeScript? It depends what types you're dealing with.
Checking for `HTMLElement`:

```ts
// option 1: use assertions to avoid the issue entirely
const element = document.querySelector<HTMLElement>(".some-input");

// option 2: check the namespaceURI
const isHTMLElement = (e: Element): e is HTMLElement =>
  e.namespaceURI === "http://www.w3.org/1999/xhtml";
```

yes, really.

For specific element types it's arguably more annoying, depending on whether you use
unions.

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
}
```

[^protochain]: [Inheritance and the prototype chain on MDN](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Inheritance_and_the_prototype_chain)

[^new]: [The `new` operator on MDN](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/new)

[^hasinstance]: [`Symbol.hasInstance` on MDN](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Symbol/hasInstance)

[^isarray]: [`Array.isArray()` on MDN](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array/isArray)

[^iserror]: [`Error.isError()` on MDN](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/isError)
