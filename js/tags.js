// Multi-select "tags" input with auto-complete.
// Usage: const t = createTagInput(el, { suggest: () => [{name, count}], placeholder });
//        t.get() → ["Maria G.", "Jun Park"];  t.set([...]);  t.commit() (adds any half-typed name)
import { cleanName, normKey, dedupe } from "./names.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function createTagInput(root, { suggest = () => [], placeholder = "Add a name…", max = 10, label = "Names" } = {}) {
  root.classList.add("tags");
  root.innerHTML = `
    <div class="tags-box">
      <input class="tags-input" type="text" autocomplete="off" autocapitalize="words" spellcheck="false"
        enterkeyhint="enter" aria-label="${esc(label)}" />
    </div>
    <ul class="tags-sugg" role="listbox" hidden></ul>`;
  const box = root.querySelector(".tags-box");
  const input = root.querySelector(".tags-input");
  const list = root.querySelector(".tags-sugg");
  let tags = [];
  let items = [];
  let active = -1;

  const changed = () => root.dispatchEvent(new Event("input", { bubbles: true }));
  const sugg = () => suggest().map((s) => (typeof s === "string" ? { name: s } : s));

  function render() {
    box.querySelectorAll(".tag").forEach((t) => t.remove());
    tags.forEach((t, i) => {
      const chip = document.createElement("span");
      chip.className = "tag";
      chip.innerHTML = `<span class="tag-text"></span><button type="button" class="tag-x" aria-label="Remove ${esc(t)}">×</button>`;
      chip.querySelector(".tag-text").textContent = t;
      chip.querySelector(".tag-x").addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        tags.splice(i, 1); render(); changed(); input.focus();
      });
      box.insertBefore(chip, input);
    });
    input.placeholder = tags.length ? (tags.length < max ? "＋ another" : "") : placeholder;
    input.disabled = tags.length >= max;
  }

  function add(raw) {
    let name = cleanName(raw);
    input.value = "";
    if (!name) return;
    const k = normKey(name);
    if (tags.some((t) => normKey(t) === k) || tags.length >= max) { closeList(); return; }
    const known = sugg().find((s) => normKey(s.name) === k); // reuse existing spelling/casing
    if (known) name = known.name;
    tags.push(name);
    render(); closeList(); changed();
  }

  function openList() {
    const q = normKey(input.value);
    const all = sugg();
    items = all.filter((s) => {
      const k = normKey(s.name);
      return !tags.some((t) => normKey(t) === k) && (!q || k.includes(q));
    });
    // best matches first: names that start with what you typed
    if (q) items.sort((a, b) => (normKey(b.name).startsWith(q) - normKey(a.name).startsWith(q)));
    items = items.slice(0, 8);
    if (q && !all.some((s) => normKey(s.name) === q)) items.push({ name: cleanName(input.value), isNew: true });
    if (!items.length) return closeList();
    active = q ? 0 : -1;
    paint();
    list.hidden = false;
  }
  function paint() {
    list.innerHTML = items.map((s, i) => `<li role="option" data-i="${i}" class="${i === active ? "active" : ""}${s.isNew ? " new" : ""}">
      <span>${s.isNew ? `➕ Add “${esc(s.name)}”` : esc(s.name)}</span>${s.count ? `<small>${s.count} steal${s.count === 1 ? "" : "s"}</small>` : ""}</li>`).join("");
  }
  function closeList() { list.hidden = true; active = -1; }

  // mousedown (not click) so the input doesn't blur first
  list.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const li = e.target.closest("li");
    if (li) { add(items[+li.dataset.i].name); input.focus(); }
  });
  box.addEventListener("mousedown", (e) => {
    if (e.target === box) { e.preventDefault(); input.focus(); }
  });

  input.addEventListener("input", (e) => {
    e.stopPropagation();
    // typing/pasting a comma (mobile keyboards don't always send keydown) finishes a name
    if (/[,;]/.test(input.value)) {
      const parts = input.value.split(/[,;]/);
      const rest = parts.pop();
      parts.forEach(add);
      input.value = rest;
    }
    openList();
    changed();
  });
  input.addEventListener("focus", openList);
  input.addEventListener("blur", () => { if (input.value.trim()) add(input.value); closeList(); });
  input.addEventListener("keydown", (e) => {
    const open = !list.hidden;
    if (e.key === "Enter" || (e.key === "Tab" && input.value.trim())) {
      if (input.value.trim() || (open && active >= 0)) {
        e.preventDefault();
        add(open && active >= 0 ? items[active].name : input.value);
      } else if (e.key === "Enter") {
        e.preventDefault(); // don't submit the whole form from an empty tag box
      }
    } else if (e.key === "Backspace" && !input.value && tags.length) {
      tags.pop(); render(); changed();
    } else if (e.key === "ArrowDown" && open) {
      e.preventDefault(); active = (active + 1) % items.length; paint();
    } else if (e.key === "ArrowUp" && open) {
      e.preventDefault(); active = (active - 1 + items.length) % items.length; paint();
    } else if (e.key === "Escape" && open) {
      e.preventDefault(); e.stopPropagation(); closeList();
    }
  });

  render();
  return {
    get: () => tags.slice(),
    set(names) { tags = dedupe(names || []).slice(0, max); input.value = ""; render(); },
    commit() { if (input.value.trim()) add(input.value); },
    focus() { input.focus(); },
    input,
  };
}
