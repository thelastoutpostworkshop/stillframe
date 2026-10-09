"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const controls = {
    folder: $("choose-folder"), emptyFolder: $("empty-choose-folder"), noImagesFolder: $("no-images-choose-folder"),
    folderDetails: $("folder-details"), folderName: $("folder-name"), folderPath: $("folder-path"), reload: $("reload-folder"),
    duration: $("duration"), durationField: $("duration-field"), durationError: $("duration-error"), loop: $("loop"),
    empty: $("empty-state"), loading: $("loading-state"), noImages: $("no-images-state"), noImagesTitle: $("no-images-title"), noImagesMessage: $("no-images-message"), lineup: $("lineup"),
    hint: $("collection-hint"), count: $("image-count"), reset: $("reset-order"), launch: $("launch"),
    runtime: $("runtime-summary"), alert: $("alert"), alertMessage: $("alert-message"), dismiss: $("dismiss-alert"),
    status: $("save-status"), announcer: $("announcer"),
  };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  let library = null;
  let orderedIds = [];
  let isLoading = false;
  let isLaunching = false;
  let draggedId = null;
  let saveTimer = null;
  let saveQueue = Promise.resolve();
  let savedVersion = 0;
  let pendingSaves = 0;
  let sessionDirty = false;
  let lastValidDurationSeconds = 5;
  let closingAllowed = false;
  let closeInProgress = false;

  const api = window.slideshow;

  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.classList.add("icon");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#icon-${name}`);
    svg.append(use);
    return svg;
  }

  function setStatus(message) {
    controls.status.replaceChildren();
    const dot = document.createElement("span");
    dot.className = "status-dot";
    controls.status.append(dot, document.createTextNode(message));
  }

  function showError(error, fallback) {
    controls.alertMessage.textContent = error instanceof Error && error.message ? error.message : fallback;
    controls.alert.hidden = false;
  }

  function announce(message) {
    controls.announcer.textContent = "";
    requestAnimationFrame(() => { controls.announcer.textContent = message; });
  }

  function durationValue() {
    const raw = controls.duration.value.trim();
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 1 && value <= 3600 ? value : null;
  }

  function validateDuration(showValidation = false) {
    const duration = durationValue();
    const valid = duration !== null;
    if (valid) lastValidDurationSeconds = duration;
    controls.durationField.classList.toggle("invalid", !valid && showValidation);
    controls.duration.setAttribute("aria-invalid", String(!valid));
    controls.durationError.hidden = valid || !showValidation;
    return valid;
  }

  function formatDuration(seconds) {
    seconds = Number(seconds.toFixed(2));
    if (seconds < 60) return `${seconds} sec`;
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const remaining = Number((seconds % 60).toFixed(2));
    return [hours ? `${hours} hr` : "", minutes ? `${minutes} min` : "", remaining ? `${remaining} sec` : ""].filter(Boolean).join(" ");
  }

  function refreshSummary() {
    const count = orderedIds.length;
    const duration = durationValue();
    controls.count.textContent = `${count} ${count === 1 ? "image" : "images"}`;
    controls.reset.disabled = !library || !library.images.length || isLoading;
    controls.launch.disabled = !count || duration === null || isLoading || isLaunching;
    if (!count) controls.runtime.textContent = library?.images.length ? "Reset order or reload your collection to bring your images back." : library ? "Add images or reload your collection to get started." : "Choose your images to get started.";
    else if (duration === null) controls.runtime.textContent = "Choose a valid time per image to launch.";
    else controls.runtime.textContent = `${count} ${count === 1 ? "image" : "images"} · ${formatDuration(count * duration)} per ${controls.loop.checked ? "loop" : "slideshow"} · Fullscreen`;
    controls.launch.replaceChildren(icon("play"), document.createTextNode(isLaunching ? "Launching…" : "Launch slideshow"));
  }

  function setLoading(loading) {
    isLoading = loading;
    controls.folder.disabled = loading;
    controls.emptyFolder.disabled = loading;
    controls.noImagesFolder.disabled = loading;
    controls.reload.disabled = loading;
    renderStates();
    refreshSummary();
  }

  function renderStates() {
    controls.loading.hidden = !isLoading;
    controls.empty.hidden = isLoading || library !== null;
    controls.noImages.hidden = isLoading || library === null || orderedIds.length !== 0;
    controls.lineup.hidden = isLoading || orderedIds.length === 0;
    controls.hint.hidden = isLoading || orderedIds.length === 0;
    controls.folderDetails.hidden = library === null;
    const hasRemovedImages = library && library.images.length > 0 && orderedIds.length === 0;
    controls.noImagesTitle.textContent = hasRemovedImages ? "Your lineup is empty." : "No images in this folder yet.";
    controls.noImagesMessage.textContent = hasRemovedImages ? "Use Reset order to bring your images back, or reload your collection to start fresh." : "Add supported images directly to this folder and reload, or choose another collection.";
    controls.noImagesFolder.replaceChildren(icon(hasRemovedImages ? "reset" : "folder"), document.createTextNode(hasRemovedImages ? "Restore your images" : "Choose another folder"));
  }

  function normalizeLibrary(next) {
    if (!next || !Array.isArray(next.images)) throw new Error("This folder could not be opened. Please choose it again.");
    const seen = new Set();
    const images = next.images.filter((item) => {
      if (!item || typeof item.id !== "string" || typeof item.name !== "string" || typeof item.src !== "string" || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
    const requested = Array.isArray(next.orderedIds) ? next.orderedIds : images.map((item) => item.id);
    const validIds = new Set(images.map((item) => item.id));
    const order = [...new Set(requested)].filter((id) => validIds.has(id));
    return { ...next, images, orderedIds: order };
  }

  function applyLibrary(next, keepPreferences = false) {
    library = normalizeLibrary(next);
    orderedIds = [...library.orderedIds];
    controls.folderName.textContent = library.folderName || "Image collection";
    controls.folderPath.textContent = library.folderPath || "";
    controls.folderPath.title = library.folderPath || "";
    if (!keepPreferences) {
      const duration = Number(library.durationSeconds);
      controls.duration.value = Number.isFinite(duration) && duration >= 1 && duration <= 3600 ? String(duration) : "5";
      controls.loop.checked = library.loop !== false;
    }
    validateDuration();
    renderCards();
    renderStates();
    refreshSummary();
    sessionDirty = false;
    setStatus("Saved on this computer");
  }

  function saveSession(immediate = false) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!library || !api) return Promise.resolve();
    const duration = durationValue();
    if (duration !== null) lastValidDurationSeconds = duration;
    sessionDirty = true;
    const version = ++savedVersion;
    setStatus("Saving changes…");
    const enqueue = () => {
      const snapshot = { orderedIds: [...orderedIds], durationSeconds: durationValue() ?? lastValidDurationSeconds, loop: controls.loop.checked };
      pendingSaves += 1;
      saveQueue = saveQueue.catch(() => {}).then(async () => {
        try {
          await api.saveSession(snapshot);
          if (version === savedVersion) {
            sessionDirty = false;
            setStatus("Saved on this computer");
          }
        } catch (error) {
          if (version === savedVersion) setStatus("Changes need saving");
          showError(error, "Your preferences could not be saved. Please try again.");
        }
      }).finally(() => { pendingSaves -= 1; });
      return saveQueue;
    };
    if (immediate) return enqueue();
    saveTimer = setTimeout(() => { saveTimer = null; enqueue(); }, 350);
    return Promise.resolve();
  }

  function moveImage(id, targetIndex, focusDirection) {
    const from = orderedIds.indexOf(id);
    if (from === -1 || targetIndex < 0 || targetIndex >= orderedIds.length || from === targetIndex) return;
    orderedIds.splice(from, 1);
    orderedIds.splice(targetIndex, 0, id);
    renderCards();
    refreshSummary();
    saveSession();
    const image = library.images.find((item) => item.id === id);
    announce(`${image.name} moved to position ${targetIndex + 1} of ${orderedIds.length}.`);
    if (focusDirection) {
      const card = [...controls.lineup.children].find((item) => item.dataset.imageId === id);
      const button = card?.querySelector(`[data-action="${focusDirection}"]`);
      (button && !button.disabled ? button : card?.querySelector(".remove-image"))?.focus();
    }
  }

  function removeImage(id) {
    const index = orderedIds.indexOf(id);
    const image = library.images.find((item) => item.id === id);
    orderedIds = orderedIds.filter((value) => value !== id);
    renderCards();
    renderStates();
    refreshSummary();
    saveSession();
    announce(`${image.name} removed from the slideshow. Reload the collection to bring it back.`);
    const next = controls.lineup.children[Math.min(index, orderedIds.length - 1)];
    if (next) next.querySelector(".remove-image").focus();
    else controls.reload.focus();
  }

  function createMoveButton(image, index, direction) {
    const earlier = direction === "earlier";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "move-button";
    button.dataset.action = direction;
    button.setAttribute("aria-label", `Move ${image.name} ${direction}`);
    button.title = `Move ${direction}`;
    button.disabled = earlier ? index === 0 : index === orderedIds.length - 1;
    button.append(icon(earlier ? "left" : "right"));
    button.addEventListener("click", () => moveImage(image.id, index + (earlier ? -1 : 1), direction));
    return button;
  }

  function renderCards() {
    const imageById = new Map(library?.images.map((item) => [item.id, item]) || []);
    const fragment = document.createDocumentFragment();
    orderedIds.forEach((id, index) => {
      const image = imageById.get(id);
      if (!image) return;
      const card = document.createElement("article");
      card.className = "image-card";
      card.dataset.imageId = id;
      card.draggable = true;
      card.setAttribute("aria-label", `Image ${index + 1} of ${orderedIds.length}: ${image.name}`);
      const preview = document.createElement("div");
      preview.className = "image-card-preview";
      const thumbnail = document.createElement("img");
      thumbnail.src = image.src;
      thumbnail.alt = image.name;
      thumbnail.loading = "lazy";
      thumbnail.draggable = false;
      thumbnail.addEventListener("error", () => {
        const error = document.createElement("span");
        error.className = "image-error";
        error.textContent = "Preview unavailable";
        thumbnail.replaceWith(error);
      }, { once: true });
      const order = document.createElement("span");
      order.className = "order-badge";
      order.setAttribute("aria-hidden", "true");
      order.textContent = String(index + 1).padStart(2, "0");
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove-image";
      remove.setAttribute("aria-label", `Remove ${image.name} from slideshow`);
      remove.title = "Remove from slideshow (keeps the original file)";
      remove.append(icon("close"));
      remove.addEventListener("click", () => removeImage(id));
      preview.append(thumbnail, order, remove);
      const details = document.createElement("div");
      details.className = "image-card-details";
      const name = document.createElement("p");
      name.className = "image-name";
      name.textContent = image.name;
      name.title = image.name;
      const actions = document.createElement("div");
      actions.className = "card-actions";
      const grip = document.createElement("span");
      grip.className = "card-grip";
      grip.setAttribute("aria-hidden", "true");
      grip.append(icon("grip"), document.createTextNode("Drag to move"));
      const moves = document.createElement("div");
      moves.className = "move-buttons";
      moves.append(createMoveButton(image, index, "earlier"), createMoveButton(image, index, "later"));
      actions.append(grip, moves);
      details.append(name, actions);
      card.append(preview, details);
      card.addEventListener("dragstart", (event) => {
        if (event.target.closest("button")) { event.preventDefault(); return; }
        draggedId = id;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", id);
        requestAnimationFrame(() => card.classList.add("dragging"));
      });
      card.addEventListener("dragover", (event) => {
        if (!draggedId || draggedId === id) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        card.classList.add("drag-over");
      });
      card.addEventListener("dragleave", (event) => { if (!card.contains(event.relatedTarget)) card.classList.remove("drag-over"); });
      card.addEventListener("drop", (event) => {
        event.preventDefault();
        card.classList.remove("drag-over");
        if (draggedId) moveImage(draggedId, orderedIds.indexOf(id));
      });
      card.addEventListener("dragend", () => {
        draggedId = null;
        controls.lineup.querySelectorAll(".dragging, .drag-over").forEach((item) => item.classList.remove("dragging", "drag-over"));
      });
      fragment.append(card);
    });
    controls.lineup.replaceChildren(fragment);
  }

  async function chooseFolder() {
    if (!api || isLoading) return;
    controls.alert.hidden = true;
    setLoading(true);
    try {
      await saveSession(true);
      const next = await api.chooseFolder();
      if (next) {
        const keepPreferences = library === null;
        applyLibrary(next, keepPreferences);
        await saveSession(true);
        announce(`${orderedIds.length} images loaded. Your collection is ready to arrange.`);
      }
    } catch (error) {
      showError(error, "The folder could not be opened. Please choose another folder.");
    } finally { setLoading(false); }
  }

  async function reloadCollection() {
    if (!api || !library || isLoading) return;
    controls.alert.hidden = true;
    setLoading(true);
    try {
      await saveSession(true);
      const next = await api.restoreSession();
      if (next) {
        const restored = normalizeLibrary(next);
        const existing = new Set(orderedIds);
        const restoredIds = new Set(restored.images.map((image) => image.id));
        const surviving = orderedIds.filter((id) => restoredIds.has(id));
        const additions = restored.images.filter((image) => !existing.has(image.id)).sort((a, b) => collator.compare(a.name, b.name)).map((image) => image.id);
        restored.orderedIds = [...surviving, ...additions];
        applyLibrary(restored, true);
        await saveSession(true);
        announce(`Collection reloaded. ${orderedIds.length} images available.`);
      } else showError(null, "This folder is no longer available. Choose the folder again.");
    } catch (error) { showError(error, "The collection could not be reloaded. Choose the folder again."); }
    finally { setLoading(false); }
  }

  async function launch() {
    if (!api || isLaunching || !orderedIds.length || !validateDuration(true)) return;
    isLaunching = true;
    controls.alert.hidden = true;
    refreshSummary();
    try {
      await saveSession(true);
      await api.launch({ orderedIds: [...orderedIds], durationSeconds: durationValue(), loop: controls.loop.checked });
    } catch (error) { showError(error, "The slideshow could not be launched. Please try again."); }
    finally { isLaunching = false; refreshSummary(); }
  }

  controls.folder.addEventListener("click", chooseFolder);
  controls.emptyFolder.addEventListener("click", chooseFolder);
  controls.noImagesFolder.addEventListener("click", () => {
    if (library?.images.length && !orderedIds.length) controls.reset.click();
    else chooseFolder();
  });
  controls.reload.addEventListener("click", reloadCollection);
  controls.launch.addEventListener("click", launch);
  controls.dismiss.addEventListener("click", () => { controls.alert.hidden = true; });
  controls.reset.addEventListener("click", () => {
    if (!library) return;
    orderedIds = [...library.images].sort((a, b) => collator.compare(a.name, b.name)).map((image) => image.id);
    renderCards();
    renderStates();
    refreshSummary();
    saveSession();
    announce("All images restored to filename order.");
  });
  controls.duration.addEventListener("input", () => { validateDuration(true); refreshSummary(); saveSession(); });
  controls.duration.addEventListener("blur", () => { validateDuration(true); saveSession(true); });
  controls.loop.addEventListener("change", () => { refreshSummary(); saveSession(); });
  document.querySelector(".brand").addEventListener("click", (event) => { event.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); });
  window.addEventListener("beforeunload", (event) => {
    if (closingAllowed || (!sessionDirty && !saveTimer && pendingSaves === 0)) return;
    // Electron cancels closing when returnValue is false, without a browser prompt.
    event.preventDefault();
    event.returnValue = false;
    if (closeInProgress) return;
    closeInProgress = true;
    (async () => {
      try {
        await saveSession(true);
        await saveQueue;
      } catch {
        // A failed save must not trap the user in the app.
      } finally {
        closingAllowed = true;
        window.close();
      }
    })();
  });

  async function initialize() {
    refreshSummary();
    if (!api) {
      showError(null, "Open Stillframe through the desktop app to choose an image folder.");
      return;
    }
    setLoading(true);
    try {
      const restored = await api.restoreSession();
      if (restored) applyLibrary(restored);
    } catch (error) { showError(error, "Your previous collection could not be restored. Choose a folder to start again."); }
    finally { setLoading(false); }
  }

  initialize();
})();
