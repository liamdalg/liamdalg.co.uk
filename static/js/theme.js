(() => {
    const toggle = document.getElementById("theme-toggle");
    toggle?.addEventListener("click", () => {
        const next = document.documentElement.classList.contains("dark") ? "light" : "dark";
        localStorage.setItem("theme", next);
        document.documentElement.classList.toggle("dark", next === "dark");
    });

    // Light text on a white page is unreadable, so always print the light theme
    let wasDark = false;
    window.addEventListener("beforeprint", () => {
        wasDark = document.documentElement.classList.contains("dark");
        document.documentElement.classList.remove("dark");
    });
    window.addEventListener("afterprint", () => {
        document.documentElement.classList.toggle("dark", wasDark);
    });
})();
