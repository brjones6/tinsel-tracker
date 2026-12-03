// Shared photo helpers: shrink a picked image to a small JPEG, and a full-screen viewer.

// Firestore documents max out at 1 MiB, so photos are resized/compressed until the
// data URL is under ~700 KB (usually 150–400 KB for a phone photo).
export async function compressImage(file, { maxDim = 1280, limit = 700_000 } = {}) {
  if (!file || !file.type.startsWith("image/")) throw new Error("That file isn't an image.");
  const img = await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const i = new Image();
    i.onload = () => { URL.revokeObjectURL(url); resolve(i); };
    i.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Couldn't read that image — try a JPG or PNG.")); };
    i.src = url;
  });
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  let dim = maxDim, q = 0.8, out = "";
  for (let i = 0; i < 10; i++) {
    const scale = Math.min(1, dim / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    out = canvas.toDataURL("image/jpeg", q);
    if (out.length <= limit) return out;
    if (q > 0.55) q -= 0.1; else dim = Math.round(dim * 0.8);
  }
  if (out.length > limit) throw new Error("That photo is too large even after shrinking.");
  return out;
}

// Fill every <img data-photo="moveId"> inside `root` using store.getPhoto (cached).
export function fillPhotos(root, store) {
  root.querySelectorAll("img[data-photo]").forEach(async (img) => {
    if (img.dataset.loaded === img.dataset.photo) return;
    const id = img.dataset.photo;
    const src = await store.getPhoto(id);
    if (img.dataset.photo !== id) return; // element was reused for another move
    if (src) { img.src = src; img.dataset.loaded = id; img.closest(".ph")?.classList.remove("ph-loading"); }
    else img.closest(".ph")?.classList.add("ph-missing");
  });
}

// Full-screen viewer
let dlg;
export function openPhoto(src, caption = "") {
  if (!src) return;
  if (!dlg) {
    dlg = document.createElement("dialog");
    dlg.className = "photo-dlg";
    dlg.innerHTML = `<button type="button" class="photo-close" aria-label="Close">✕</button><img alt="" /><p></p>`;
    dlg.addEventListener("click", () => dlg.close());
    document.body.appendChild(dlg);
  }
  dlg.querySelector("img").src = src;
  dlg.querySelector("img").alt = caption || "Steal photo";
  dlg.querySelector("p").textContent = caption;
  dlg.showModal();
}

// Click any element with data-open-photo="moveId" to view it full size.
export function wirePhotoClicks(root, store, captionFor = () => "") {
  root.addEventListener("click", async (e) => {
    const el = e.target.closest("[data-open-photo]");
    if (!el || !root.contains(el)) return;
    e.preventDefault();
    const id = el.dataset.openPhoto;
    openPhoto(await store.getPhoto(id), captionFor(id));
  });
}
