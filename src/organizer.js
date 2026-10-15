"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const controls = {
    addImages: $("add-images"), imageFiles: $("image-files"), browseImages: $("browse-images"),
    dropZone: $("drop-zone"), dropTitle: $("drop-title"), dropHint: $("drop-hint"), feedback: $("import-feedback"),
    duration: $("duration"), durationField: $("duration-field"), durationError: $("duration-error"), loop: $("loop"),
    thumbnailSize: $("thumbnail-size"), thumbnailSizeValue: $("thumbnail-size-value"),
    loading: $("loading-state"), lineup: $("lineup"), insertionMarker: $("insertion-marker"),
    hint: $("collection-hint"), count: $("image-count"), reset: $("reset-order"), launch: $("launch"),
    runtime: $("runtime-summary"), alert: $("alert"), alertMessage: $("alert-message"), dismiss: $("dismiss-alert"),
    status: $("save-status"), announcer: $("announcer"),
    sequenceSelect: $("sequence-select"), sequenceInfo: $("sequence-info"), sequenceStatus: $("sequence-status"),
    newSequence: $("new-sequence"), saveSequence: $("save-sequence"), playSequence: $("play-sequence"),
    deleteSequence: $("delete-sequence"), activeSequenceName: $("active-sequence-name"),
    saveDialog: $("sequence-save-dialog"), saveForm: $("sequence-save-form"), sequenceName: $("sequence-name"),
    saveDialogTitle: $("sequence-save-title"), saveDialogDescription: $("sequence-save-description"),
    nameError: $("sequence-name-error"), saveConfirm: $("sequence-save-confirm"), saveCancel: $("sequence-save-cancel"),
    deleteDialog: $("sequence-delete-dialog"), deleteName: $("sequence-delete-name"),
    deleteConfirm: $("sequence-delete-confirm"), deleteCancel: $("sequence-delete-cancel"),
  };
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  let library = null;
  let activeSequenceId = null;
  let libraryGeneration = 0;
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
  let importQueue = Promise.resolve();
  let workspaceQueue = Promise.resolve();
  let pendingImports = 0;
  let sequenceQueue = Promise.resolve();
  let pendingSequenceOperations = 0;
  let sequences = [];
  let sequencesLoading = true;
  let initialized = false;
  let deletingSequenceId = null;
  let sequenceSaveMode = "copy";
  let externalDragDepth = 0;
  let dragInsertion = null;
  let dragPointer = null;
  let dragScrollFrame = null;
  let initializationPromise = Promise.resolve();

  const api = window.slideshow;

  function sequenceModalOpen() {
    return controls.saveDialog.open || controls.deleteDialog.open;
  }

  function editingBlocked() {
    return isLoading || pendingSequenceOperations > 0 || sequenceModalOpen() || closeInProgress;
  }

  function preferencesBlocked() {
    return !initialized || isLoading || pendingSequenceOperations > 0 || sequenceModalOpen() || closeInProgress;
  }

  function selectedSequence() {
    return sequences.find((sequence) => sequence.id === controls.sequenceSelect.value);
  }

  function refreshInteractions() {
    const blocked = editingBlocked();
    controls.addImages.disabled = blocked;
    controls.browseImages.disabled = blocked;
    controls.duration.disabled = preferencesBlocked();
    controls.loop.disabled = preferencesBlocked();
    controls.thumbnailSize.disabled = preferencesBlocked();
    controls.dropZone.setAttribute("aria-busy", String(isLoading || pendingSequenceOperations > 0));
    controls.lineup.querySelectorAll(".image-card").forEach((card, index) => {
      card.draggable = !blocked;
      card.querySelector(".remove-image").disabled = blocked;
      card.querySelector('[data-action="earlier"]').disabled = blocked || index === 0;
      card.querySelector('[data-action="later"]').disabled = blocked || index === orderedIds.length - 1;
    });
    const sequenceBlocked = blocked || isLaunching || sequencesLoading || !api || !initialized;
    const selected = selectedSequence();
    const validCurrent = durationValue() !== null;
    controls.newSequence.disabled = sequenceBlocked || !validCurrent;
    controls.saveSequence.disabled = sequenceBlocked || !validCurrent;
    controls.sequenceSelect.disabled = sequenceBlocked || !sequences.length;
    controls.playSequence.disabled = sequenceBlocked || !selected
      || (selected.id === activeSequenceId ? orderedIds.length === 0 : selected.imageCount === 0);
    controls.deleteSequence.disabled = sequenceBlocked || !selected;
    controls.sequenceName.disabled = pendingSequenceOperations > 0;
    controls.saveConfirm.disabled = pendingSequenceOperations > 0;
    controls.deleteConfirm.disabled = pendingSequenceOperations > 0;
    controls.saveCancel.disabled = pendingSequenceOperations > 0;
    controls.deleteCancel.disabled = pendingSequenceOperations > 0;
    controls.saveDialog.setAttribute("aria-busy", String(pendingSequenceOperations > 0));
    controls.deleteDialog.setAttribute("aria-busy", String(pendingSequenceOperations > 0));
  }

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

  function savedStatusMessage() {
    return activeSequenceId ? "Sequence saved automatically" : "Saved on this computer";
  }

  function refreshActiveSequenceName() {
    const sequence = sequences.find((item) => item.id === activeSequenceId) || library?.activeSequence;
    const name = activeSequenceId && sequence ? sequence.name : "Unnamed sequence";
    controls.activeSequenceName.textContent = `Editing: ${name}`;
    controls.activeSequenceName.title = `Editing: ${name}`;
    controls.activeSequenceName.dataset.sequenceId = activeSequenceId || "";
  }

  function setActiveSequence(id, sequence = null) {
    const nextId = typeof id === "string" ? id : null;
    if (nextId !== activeSequenceId) libraryGeneration += 1;
    activeSequenceId = nextId;
    if (library) {
      library.activeSequenceId = activeSequenceId;
      library.activeSequence = sequence?.id === activeSequenceId ? sequence : null;
    }
    refreshActiveSequenceName();
  }

  function errorMessage(error, fallback) {
    const message = typeof error?.message === "string" && error.message ? error.message : fallback;
    return message.replace(/^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/, "");
  }

  function showError(error, fallback) {
    controls.alertMessage.textContent = errorMessage(error, fallback);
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

  function thumbnailSizeValue() {
    const size = Number(controls.thumbnailSize.value);
    return Number.isInteger(size) && size >= 160 && size <= 360 ? size : 220;
  }

  function updateThumbnailSize(value = controls.thumbnailSize.value) {
    const size = Number(value);
    const validSize = Number.isInteger(size) && size >= 160 && size <= 360 ? size : 220;
    controls.thumbnailSize.value = String(validSize);
    controls.thumbnailSizeValue.value = `${validSize} px`;
    controls.thumbnailSize.setAttribute("aria-valuetext", `${validSize} pixels`);
    document.documentElement.style.setProperty("--thumbnail-size", `${validSize}px`);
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
    controls.reset.disabled = !library || !library.images.length || editingBlocked();
    controls.launch.disabled = !count || duration === null || editingBlocked() || isLaunching;
    if (!count) controls.runtime.textContent = library?.images.length ? "Add more images or use Reset order to bring your lineup back." : "Add your images to get started.";
    else if (duration === null) controls.runtime.textContent = "Choose a valid time per image to launch.";
    else controls.runtime.textContent = `${count} ${count === 1 ? "image" : "images"} · ${formatDuration(count * duration)} per ${controls.loop.checked ? "loop" : "slideshow"} · Fullscreen`;
    controls.launch.replaceChildren(icon("play"), document.createTextNode(isLaunching ? "Launching…" : "Launch slideshow"));
    refreshInteractions();
  }

  function setLoading(loading) {
    isLoading = loading;
    if (loading) clearDrag();
    renderStates();
    refreshSummary();
  }

  function renderStates() {
    controls.loading.hidden = !isLoading;
    controls.lineup.hidden = isLoading || orderedIds.length === 0;
    controls.hint.hidden = isLoading || orderedIds.length === 0;
    controls.dropZone.classList.toggle("is-empty", !isLoading && orderedIds.length === 0);
    controls.dropZone.classList.toggle("is-loading", isLoading);
    controls.dropHint.textContent = library?.images.length && orderedIds.length === 0 ? "Drop more images, or use Reset order to restore your lineup." : "Your files stay exactly where they are.";
  }

  function normalizeLibrary(next) {
    if (!next || !Array.isArray(next.images)) throw new Error("Your images could not be loaded. Please add them again.");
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
    libraryGeneration += 1;
    setActiveSequence(library.activeSequenceId, library.activeSequence);
    if (library.activeSequence) storeSequenceMetadata(library.activeSequence);
    orderedIds = [...library.orderedIds];
    if (!keepPreferences) {
      const duration = Number(library.durationSeconds);
      controls.duration.value = Number.isFinite(duration) && duration >= 1 && duration <= 3600 ? String(duration) : "5";
      controls.loop.checked = library.loop !== false;
      updateThumbnailSize(library.thumbnailSize);
    }
    validateDuration();
    renderCards();
    renderStates();
    refreshSummary();
    sessionDirty = false;
    setStatus(savedStatusMessage());
  }

  function saveSession(immediate = false) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!library || !api) return Promise.resolve(true);
    const duration = durationValue();
    if (duration !== null) lastValidDurationSeconds = duration;
    sessionDirty = true;
    const version = ++savedVersion;
    setStatus("Saving changes…");
    const enqueue = () => {
      const snapshot = { orderedIds: [...orderedIds], durationSeconds: durationValue() ?? lastValidDurationSeconds, loop: controls.loop.checked, thumbnailSize: thumbnailSizeValue() };
      const generation = libraryGeneration;
      pendingSaves += 1;
      saveQueue = saveQueue.catch(() => {}).then(async () => {
        try {
          const result = await api.saveSession(snapshot);
          const currentGeneration = generation === libraryGeneration;
          if (currentGeneration && result && Object.hasOwn(result, "activeSequenceId")) {
            setActiveSequence(result.activeSequenceId, result.sequence);
            if (result.sequence) storeSequenceMetadata(result.sequence);
          }
          if (currentGeneration && version === savedVersion) {
            sessionDirty = false;
            setStatus(savedStatusMessage());
          }
          return true;
        } catch (error) {
          if (generation === libraryGeneration && version === savedVersion) setStatus("Changes need saving");
          showError(error, "Your preferences could not be saved. Please try again.");
          return false;
        }
      }).finally(() => { pendingSaves -= 1; });
      return saveQueue;
    };
    if (immediate) return enqueue();
    saveTimer = setTimeout(() => { saveTimer = null; enqueue(); }, 350);
    return Promise.resolve(true);
  }

  function moveImage(id, targetIndex, focusDirection) {
    if (editingBlocked()) return;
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
    if (editingBlocked()) return;
    const index = orderedIds.indexOf(id);
    const image = library.images.find((item) => item.id === id);
    orderedIds = orderedIds.filter((value) => value !== id);
    renderCards();
    renderStates();
    refreshSummary();
    saveSession();
    announce(`${image.name} removed from the slideshow. Drop it again or use Reset order to bring it back.`);
    const next = controls.lineup.children[Math.min(index, orderedIds.length - 1)];
    if (next) next.querySelector(".remove-image").focus();
    else controls.addImages.focus();
  }

  function createMoveButton(image, index, direction) {
    const earlier = direction === "earlier";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "move-button";
    button.dataset.action = direction;
    button.setAttribute("aria-label", `Move ${image.name} ${direction}`);
    button.title = `Move ${direction}`;
    button.disabled = editingBlocked() || (earlier ? index === 0 : index === orderedIds.length - 1);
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
      card.draggable = !editingBlocked();
      card.setAttribute("aria-label", `Image ${index + 1} of ${orderedIds.length}: ${image.name}`);
      const preview = document.createElement("div");
      preview.className = "image-card-preview";
      const originalImage = document.createElement("img");
      originalImage.src = image.src;
      originalImage.alt = image.name;
      originalImage.loading = "lazy";
      originalImage.draggable = false;
      originalImage.addEventListener("error", () => {
        const error = document.createElement("span");
        error.className = "image-error";
        error.textContent = "Preview unavailable";
        originalImage.replaceWith(error);
      }, { once: true });
      const order = document.createElement("span");
      order.className = "order-badge";
      order.setAttribute("aria-hidden", "true");
      order.textContent = String(index + 1).padStart(2, "0");
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove-image";
      remove.disabled = editingBlocked();
      remove.setAttribute("aria-label", `Remove ${image.name} from slideshow`);
      remove.title = "Remove from slideshow (keeps the original file)";
      remove.append(icon("close"));
      remove.addEventListener("click", () => removeImage(id));
      preview.append(originalImage, order, remove);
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
        if (editingBlocked() || event.target.closest("button")) { event.preventDefault(); return; }
        clearDrag();
        draggedId = id;
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", id);
        requestAnimationFrame(() => { if (draggedId === id && card.isConnected) card.classList.add("dragging"); });
      });
      card.addEventListener("dragend", clearDrag);
      fragment.append(card);
    });
    controls.lineup.replaceChildren(fragment);
  }

  function browseImages() {
    if (!editingBlocked()) controls.imageFiles.click();
  }

  function showImportFeedback(addedCount, skippedCount) {
    const added = Number.isInteger(addedCount) && addedCount >= 0 ? addedCount : 0;
    const skipped = Number.isInteger(skippedCount) && skippedCount >= 0 ? skippedCount : 0;
    controls.feedback.dataset.addedCount = String(added);
    controls.feedback.dataset.skippedCount = String(skipped);
    controls.feedback.classList.toggle("has-skipped", skipped > 0);
    const message = `${added ? `${added} ${added === 1 ? "image" : "images"} added to your lineup.` : "No new images added."}${skipped ? ` ${skipped} ${skipped === 1 ? "file" : "files"} skipped: unsupported, folders, or already added.` : ""}`;
    controls.feedback.replaceChildren(icon(added ? "check" : "image"), document.createTextNode(message));
    controls.feedback.hidden = false;
    announce(message);
  }

  function addFiles(files, placement) {
    if (!files.length || !api || closeInProgress || pendingSequenceOperations > 0 || sequenceModalOpen()) return Promise.resolve();
    pendingImports += 1;
    setLoading(true);
    importQueue = workspaceQueue.catch(() => {}).then(async () => {
      await initializationPromise;
      controls.alert.hidden = true;
      controls.feedback.hidden = true;
      try {
        if (!await saveSession(true)) return;
        const next = normalizeLibrary(await api.addFiles(files, placement));
        applyLibrary(next, true);
        showImportFeedback(next.addedCount, next.skippedCount);
      } catch (error) {
        showError(error, "These images could not be added. Please try again.");
      } finally {
        pendingImports -= 1;
        if (pendingImports === 0) setLoading(false);
      }
    });
    workspaceQueue = importQueue;
    return importQueue;
  }

  function sequenceOptions() {
    return { orderedIds: [...orderedIds], durationSeconds: durationValue(), loop: controls.loop.checked, thumbnailSize: thumbnailSizeValue() };
  }

  function setSequenceStatus(message, kind = "success") {
    controls.sequenceStatus.textContent = message;
    controls.sequenceStatus.hidden = !message;
    controls.sequenceStatus.classList.toggle("is-warning", kind === "warning");
    controls.sequenceStatus.classList.toggle("is-error", kind === "error");
    if (message) announce(message);
  }

  function refreshSequenceInfo() {
    const sequence = selectedSequence();
    controls.sequenceInfo.textContent = sequence
      ? `${sequence.imageCount} ${sequence.imageCount === 1 ? "image" : "images"} · ${formatDuration(sequence.durationSeconds)} each · ${sequence.loop ? "Repeat" : "Play once"}`
      : "Select a saved sequence to start editing.";
    refreshActiveSequenceName();
    refreshSummary();
  }

  function renderSavedSequences(preferredId = controls.sequenceSelect.value) {
    controls.sequenceSelect.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.disabled = true;
    placeholder.textContent = sequencesLoading ? "Loading saved sequences…"
      : sequences.length ? "Choose a sequence…" : "No saved sequences yet";
    controls.sequenceSelect.append(placeholder);
    if (sequences.length) {
      sequences.sort((a, b) => collator.compare(a.name, b.name)).forEach((sequence) => {
        const option = document.createElement("option");
        option.value = sequence.id;
        option.textContent = sequence.name;
        controls.sequenceSelect.append(option);
      });
    }
    controls.sequenceSelect.value = sequences.some((sequence) => sequence.id === preferredId) ? preferredId
      : sequences.some((sequence) => sequence.id === activeSequenceId) ? activeSequenceId : "";
    refreshSequenceInfo();
  }

  async function listSavedSequences() {
    try {
      if (!api) return;
      const saved = await api.listSequences();
      if (!Array.isArray(saved)) throw new Error("Saved sequences could not be listed.");
      await initializationPromise;
      // Restoration and live autosaves may already have supplied newer active metadata.
      const merged = new Map(saved.filter((sequence) => sequence && typeof sequence.id === "string" && typeof sequence.name === "string").map((sequence) => [sequence.id, sequence]));
      sequences.forEach((sequence) => merged.set(sequence.id, sequence));
      sequences = [...merged.values()];
    } catch (error) {
      setSequenceStatus(errorMessage(error, "Saved sequences could not be listed. Please try again."), "error");
    } finally {
      sequencesLoading = false;
      renderSavedSequences(activeSequenceId || controls.sequenceSelect.value);
    }
  }

  function storeSequenceMetadata(sequence, select = false) {
    sequences = sequences.filter((item) => item.id !== sequence.id);
    sequences.push(sequence);
    if (sequence.id === activeSequenceId && library) library.activeSequence = sequence;
    renderSavedSequences(select ? sequence.id : controls.sequenceSelect.value);
  }

  function runSequenceOperation(operation, { loading = false, onError } = {}) {
    if (!api || closeInProgress || isLoading || isLaunching || pendingSequenceOperations > 0) return Promise.resolve(false);
    pendingSequenceOperations += 1;
    clearDrag();
    if (loading) setLoading(true);
    else refreshSummary();
    sequenceQueue = workspaceQueue.catch(() => {}).then(async () => {
      try {
        await initializationPromise;
        // Drain every old-order autosave before a saved library can replace the active one.
        if (!await saveSession(true)) throw new Error("Your current changes could not be saved. Please try again.");
        await saveQueue;
        await operation();
        return true;
      } catch (error) {
        setSequenceStatus(errorMessage(error, "The saved sequence could not be changed. Please try again."), "error");
        if (onError) onError(error);
        else showError(error, "The saved sequence could not be changed. Please try again.");
        return false;
      } finally {
        pendingSequenceOperations -= 1;
        if (loading) setLoading(pendingImports > 0);
        else refreshSummary();
      }
    });
    workspaceQueue = sequenceQueue;
    return sequenceQueue;
  }

  function showSequenceNameError(message) {
    controls.nameError.textContent = message;
    controls.nameError.hidden = false;
    controls.sequenceName.setAttribute("aria-invalid", "true");
  }

  function openSaveSequenceDialog(mode = "copy") {
    if ((mode === "empty" ? controls.newSequence : controls.saveSequence).disabled) return;
    sequenceSaveMode = mode;
    clearDrag();
    controls.saveDialogTitle.textContent = mode === "empty" ? "New sequence" : "Save as";
    controls.saveDialogDescription.textContent = mode === "empty"
      ? "Start a named sequence with an empty image lineup."
      : "Create a named copy of your current images and settings.";
    controls.saveConfirm.textContent = mode === "empty" ? "Create sequence" : "Save as";
    controls.sequenceName.value = "";
    controls.nameError.hidden = true;
    controls.sequenceName.setAttribute("aria-invalid", "false");
    controls.saveDialog.showModal();
    refreshSummary();
    controls.sequenceName.focus();
  }

  function saveNamedSequence() {
    if (!validateDuration(true)) return;
    const mode = sequenceSaveMode;
    const name = controls.sequenceName.value.trim();
    if (!name || name.length > 80) {
      showSequenceNameError(!name ? "Enter a name for this sequence." : "Use a name of 80 characters or fewer.");
      return;
    }
    setSequenceStatus(mode === "empty" ? "Creating empty sequence…" : "Saving sequence copy…");
    runSequenceOperation(async () => {
      let sequence;
      if (mode === "empty") {
        const settings = { durationSeconds: durationValue(), loop: controls.loop.checked, thumbnailSize: thumbnailSizeValue() };
        const result = await api.createSequence({ name, settings });
        sequence = result.sequence;
        applyLibrary(result.library);
        controls.feedback.hidden = true;
        controls.alert.hidden = true;
      } else {
        sequence = await api.saveSequence({ name, options: sequenceOptions() });
        setActiveSequence(sequence.id, sequence);
        setStatus(savedStatusMessage());
      }
      storeSequenceMetadata(sequence, true);
      if (controls.saveDialog.open) controls.saveDialog.close();
      setSequenceStatus(`${mode === "empty" ? "Created" : "Now editing"} “${sequence.name}”. Changes save automatically.`);
    }, { onError: (error) => {
      if (controls.saveDialog.open) showSequenceNameError(errorMessage(error, "The sequence could not be saved. Please try again."));
      else showError(error, "The sequence could not be saved. Please try again.");
    } });
  }

  function loadNamedSequence(play = false) {
    const selected = selectedSequence();
    if (!selected || sequenceModalOpen()
      || (play && (selected.id === activeSequenceId ? orderedIds.length === 0 : selected.imageCount === 0))) return;
    setSequenceStatus(play ? "Opening saved slideshow…" : "Loading saved sequence…");
    runSequenceOperation(async () => {
      const result = await api.loadSequence(selected.id);
      applyLibrary(result.library);
      controls.feedback.hidden = true;
      controls.alert.hidden = true;
      storeSequenceMetadata(result.sequence, true);
      const missing = result.missingCount;
      const message = missing > 0
        ? `Loaded “${result.sequence.name}” with ${orderedIds.length} available ${orderedIds.length === 1 ? "image" : "images"}. ${missing} original ${missing === 1 ? "file is" : "files are"} missing.`
        : `Loaded “${result.sequence.name}”.`;
      setSequenceStatus(message, missing > 0 ? "warning" : "success");
      if (missing > 0) showError(new Error(message), message);
      if (play && orderedIds.length && !closeInProgress) await api.launch(sequenceOptions());
    }, { loading: true, onError: (error) => {
      renderSavedSequences(activeSequenceId || "");
      showError(error, "The saved sequence could not be loaded. Please try again.");
    } });
  }

  function openDeleteSequenceDialog() {
    const selected = selectedSequence();
    if (!selected || controls.deleteSequence.disabled) return;
    clearDrag();
    deletingSequenceId = selected.id;
    controls.deleteName.textContent = `“${selected.name}”`;
    controls.deleteDialog.showModal();
    refreshSummary();
    controls.deleteCancel.focus();
  }

  function deleteNamedSequence() {
    const selected = sequences.find((sequence) => sequence.id === deletingSequenceId);
    if (!selected) return;
    setSequenceStatus("Deleting saved sequence…");
    runSequenceOperation(async () => {
      await api.deleteSequence(selected.id);
      if (activeSequenceId === selected.id) {
        setActiveSequence(null);
        setStatus(savedStatusMessage());
      }
      sequences = sequences.filter((sequence) => sequence.id !== selected.id);
      renderSavedSequences();
      if (controls.deleteDialog.open) controls.deleteDialog.close();
      setSequenceStatus(`Deleted “${selected.name}”.`);
    }, { onError: (error) => {
      if (controls.deleteDialog.open) controls.deleteDialog.close();
      showError(error, "The saved sequence could not be deleted. Please try again.");
    } });
  }

  function isFileDrag(event) {
    return Array.from(event.dataTransfer?.types || []).includes("Files");
  }

  function hideInsertionMarker() {
    dragInsertion = null;
    controls.insertionMarker.hidden = true;
    delete controls.insertionMarker.dataset.beforeId;
    delete controls.insertionMarker.dataset.insertionIndex;
  }

  function insertionAtPointer(x, y) {
    const gridBounds = controls.lineup.getBoundingClientRect();
    if (editingBlocked() || controls.lineup.hidden || x < gridBounds.left || x > gridBounds.right || y < gridBounds.top || y > gridBounds.bottom) return null;
    const cards = [...controls.lineup.querySelectorAll(".image-card")].map((card, index) => ({ card, index, bounds: card.getBoundingClientRect() }));
    if (!cards.length) return null;
    const rows = [];
    cards.forEach((item) => {
      let row = rows[rows.length - 1];
      if (!row || Math.abs(row.top - item.bounds.top) > 1) {
        row = { top: item.bounds.top, bottom: item.bounds.bottom, cards: [] };
        rows.push(row);
      }
      row.cards.push(item);
      row.bottom = Math.max(row.bottom, item.bounds.bottom);
    });
    const gap = parseFloat(getComputedStyle(controls.lineup).columnGap) || 12;
    let target;
    let markerX;
    let index;
    if (y < rows[0].top) {
      target = cards[0];
      index = 0;
      markerX = target.bounds.left - gap / 2;
    } else if (y > rows[rows.length - 1].bottom) {
      target = cards[cards.length - 1];
      index = cards.length;
      markerX = target.bounds.right + gap / 2;
    } else {
      const distance = (row) => Math.max(row.top - y, y - row.bottom, 0);
      const row = rows.reduce((nearest, item) => distance(item) < distance(nearest) ? item : nearest);
      target = row.cards.find((item) => x < item.bounds.left + item.bounds.width / 2);
      if (target) {
        index = target.index;
        markerX = target.bounds.left - gap / 2;
      } else {
        target = row.cards[row.cards.length - 1];
        index = target.index + 1;
        markerX = target.bounds.right + gap / 2;
      }
    }
    return { beforeId: orderedIds[index] ?? null, index, markerX, top: Math.max(target.bounds.top, gridBounds.top + 2), bottom: Math.min(target.bounds.bottom, gridBounds.bottom - 2) };
  }

  function updateInsertionMarker(x, y) {
    const insertion = insertionAtPointer(x, y);
    if (!insertion) { hideInsertionMarker(); return; }
    dragInsertion = insertion;
    const marker = controls.insertionMarker;
    const collection = controls.lineup.closest(".collection");
    const bounds = collection.getBoundingClientRect();
    marker.style.left = `${insertion.markerX - bounds.left - collection.clientLeft - 1.5}px`;
    marker.style.top = `${insertion.top - bounds.top - collection.clientTop}px`;
    marker.style.height = `${Math.max(0, insertion.bottom - insertion.top)}px`;
    marker.dataset.beforeId = insertion.beforeId ?? "end";
    marker.dataset.insertionIndex = String(insertion.index);
    marker.hidden = insertion.bottom - insertion.top < 8;
  }

  function dragScrollAmount() {
    if (!dragPointer || editingBlocked() || controls.lineup.hidden) return 0;
    const bounds = controls.lineup.getBoundingClientRect();
    const { x, y } = dragPointer;
    if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return 0;
    const edge = Math.min(44, bounds.height / 4);
    if (y < bounds.top + edge) return -Math.ceil(14 * (bounds.top + edge - y) / edge);
    if (y > bounds.bottom - edge) return Math.ceil(14 * (y - bounds.bottom + edge) / edge);
    return 0;
  }

  function autoScrollDrag() {
    dragScrollFrame = null;
    const amount = dragScrollAmount();
    if (!amount) return;
    const previous = controls.lineup.scrollTop;
    controls.lineup.scrollTop += amount;
    if (controls.lineup.scrollTop === previous) return;
    updateInsertionMarker(dragPointer.x, dragPointer.y);
    dragScrollFrame = requestAnimationFrame(autoScrollDrag);
  }

  function updateDragPosition(event) {
    dragPointer = { x: event.clientX, y: event.clientY };
    updateInsertionMarker(event.clientX, event.clientY);
    if (dragScrollFrame === null && dragScrollAmount()) dragScrollFrame = requestAnimationFrame(autoScrollDrag);
  }

  function clearDragPosition() {
    dragPointer = null;
    if (dragScrollFrame !== null) cancelAnimationFrame(dragScrollFrame);
    dragScrollFrame = null;
    hideInsertionMarker();
  }

  function clearDrag() {
    draggedId = null;
    externalDragDepth = 0;
    clearDragPosition();
    controls.lineup.querySelectorAll(".dragging").forEach((card) => card.classList.remove("dragging"));
    controls.dropZone.classList.remove("is-dragging-over");
    document.body.classList.remove("receiving-files");
  }

  async function launch() {
    if (!api || editingBlocked() || isLaunching || !orderedIds.length || !validateDuration(true)) return;
    isLaunching = true;
    controls.alert.hidden = true;
    refreshSummary();
    try {
      await saveSession(true);
      await api.launch({ orderedIds: [...orderedIds], durationSeconds: durationValue(), loop: controls.loop.checked, thumbnailSize: thumbnailSizeValue() });
    } catch (error) { showError(error, "The slideshow could not be launched. Please try again."); }
    finally { isLaunching = false; refreshSummary(); }
  }

  controls.addImages.addEventListener("click", browseImages);
  controls.browseImages.addEventListener("click", browseImages);
  controls.imageFiles.addEventListener("change", () => {
    const files = Array.from(controls.imageFiles.files || []);
    controls.imageFiles.value = "";
    addFiles(files);
  });
  document.addEventListener("dragenter", (event) => {
    if (isFileDrag(event) && (pendingSequenceOperations > 0 || sequenceModalOpen() || closeInProgress)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
      clearDrag();
      return;
    }
    if (draggedId) {
      updateDragPosition(event);
      if (dragInsertion) event.preventDefault();
      return;
    }
    if (!isFileDrag(event)) return;
    event.preventDefault();
    externalDragDepth += 1;
    controls.dropZone.classList.add("is-dragging-over");
    document.body.classList.add("receiving-files");
    updateDragPosition(event);
  });
  document.addEventListener("dragover", (event) => {
    if (isFileDrag(event) && (pendingSequenceOperations > 0 || sequenceModalOpen() || closeInProgress)) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "none";
      clearDrag();
      return;
    }
    if (draggedId) {
      updateDragPosition(event);
      event.dataTransfer.dropEffect = dragInsertion ? "move" : "none";
      if (dragInsertion) event.preventDefault();
      return;
    }
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    controls.dropZone.classList.add("is-dragging-over");
    document.body.classList.add("receiving-files");
    updateDragPosition(event);
  });
  document.addEventListener("dragleave", (event) => {
    if (draggedId) {
      if ((!event.relatedTarget && (event.target === document || event.target === document.documentElement || event.target === document.body))
        || (event.relatedTarget && !controls.lineup.contains(event.relatedTarget))
        || !insertionAtPointer(event.clientX, event.clientY)) clearDragPosition();
      return;
    }
    if (!isFileDrag(event) && !externalDragDepth) return;
    externalDragDepth = Math.max(0, externalDragDepth - 1);
    if (!externalDragDepth || (!event.relatedTarget && (event.target === document.documentElement || event.target === document.body))) clearDrag();
  });
  document.addEventListener("drop", (event) => {
    event.preventDefault();
    if (pendingSequenceOperations > 0 || sequenceModalOpen() || closeInProgress) {
      clearDrag();
      event.stopPropagation();
      return;
    }
    if (draggedId) {
      updateInsertionMarker(event.clientX, event.clientY);
      const id = draggedId;
      const from = orderedIds.indexOf(id);
      const targetIndex = dragInsertion ? dragInsertion.index - (from < dragInsertion.index ? 1 : 0) : -1;
      // Replacing the cards may detach the native drag source before dragend fires.
      clearDrag();
      event.stopPropagation();
      moveImage(id, targetIndex);
      return;
    }
    const hasFiles = isFileDrag(event);
    if (hasFiles) updateInsertionMarker(event.clientX, event.clientY);
    const placement = hasFiles && dragInsertion ? { beforeId: dragInsertion.beforeId } : undefined;
    clearDrag();
    if (!hasFiles) return;
    event.stopPropagation();
    addFiles(Array.from(event.dataTransfer.files || []), placement);
  }, true);
  document.addEventListener("dragend", clearDrag);
  window.addEventListener("blur", clearDrag);
  controls.lineup.addEventListener("scroll", () => {
    if (dragPointer) updateInsertionMarker(dragPointer.x, dragPointer.y);
  });
  controls.launch.addEventListener("click", launch);
  controls.dismiss.addEventListener("click", () => { controls.alert.hidden = true; });
  controls.reset.addEventListener("click", () => {
    if (!library || editingBlocked()) return;
    orderedIds = [...library.images].sort((a, b) => collator.compare(a.name, b.name)).map((image) => image.id);
    renderCards();
    renderStates();
    refreshSummary();
    saveSession();
    announce("All images restored to filename order.");
  });
  controls.duration.addEventListener("input", () => { if (preferencesBlocked()) return; validateDuration(true); refreshSummary(); saveSession(); });
  controls.duration.addEventListener("blur", () => { if (preferencesBlocked()) return; validateDuration(true); saveSession(true); });
  controls.loop.addEventListener("change", () => { if (preferencesBlocked()) return; refreshSummary(); saveSession(); });
  controls.thumbnailSize.addEventListener("input", () => {
    if (controls.thumbnailSize.disabled) return;
    updateThumbnailSize();
    saveSession();
  });
  controls.thumbnailSize.addEventListener("change", () => {
    if (controls.thumbnailSize.disabled) return;
    updateThumbnailSize();
    saveSession(true);
  });
  controls.sequenceSelect.addEventListener("change", () => {
    refreshSequenceInfo();
    loadNamedSequence();
  });
  controls.newSequence.addEventListener("click", () => openSaveSequenceDialog("empty"));
  controls.saveSequence.addEventListener("click", () => openSaveSequenceDialog("copy"));
  controls.saveForm.addEventListener("submit", (event) => { event.preventDefault(); saveNamedSequence(); });
  controls.saveCancel.addEventListener("click", () => controls.saveDialog.close());
  controls.sequenceName.addEventListener("input", () => {
    controls.nameError.hidden = true;
    controls.sequenceName.setAttribute("aria-invalid", "false");
  });
  controls.playSequence.addEventListener("click", () => loadNamedSequence(true));
  controls.deleteSequence.addEventListener("click", openDeleteSequenceDialog);
  controls.deleteConfirm.addEventListener("click", deleteNamedSequence);
  controls.deleteCancel.addEventListener("click", () => controls.deleteDialog.close());
  controls.saveDialog.addEventListener("close", refreshSummary);
  controls.deleteDialog.addEventListener("close", refreshSummary);
  [controls.saveDialog, controls.deleteDialog].forEach((dialog) => {
    dialog.addEventListener("cancel", (event) => { if (pendingSequenceOperations > 0) event.preventDefault(); });
  });
  document.querySelector(".brand").addEventListener("click", (event) => { event.preventDefault(); window.scrollTo({ top: 0, behavior: "smooth" }); });
  window.addEventListener("beforeunload", (event) => {
    if (closingAllowed || (!sessionDirty && !saveTimer && pendingSaves === 0 && pendingImports === 0 && pendingSequenceOperations === 0)) return;
    // Electron cancels closing when returnValue is false, without a browser prompt.
    event.preventDefault();
    event.returnValue = false;
    if (closeInProgress) return;
    closeInProgress = true;
    refreshSummary();
    (async () => {
      try {
        await workspaceQueue;
        await importQueue;
        await sequenceQueue;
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
    updateThumbnailSize();
    refreshSummary();
    if (!api) {
      initialized = true;
      showError(null, "Open Stillframe through the desktop app to add images.");
      refreshSummary();
      return;
    }
    setLoading(true);
    try {
      const restored = await api.restoreSession();
      if (restored) applyLibrary(restored);
    } catch (error) { showError(error, "Your previous collection could not be restored. Add your images to start again."); }
    finally {
      initialized = true;
      setLoading(pendingImports > 0);
    }
  }

  initializationPromise = initialize();
  listSavedSequences();
})();
