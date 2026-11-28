# Stillframe

A Windows Electron app for arranging images and playing them fullscreen.

[Native Rust version and build instructions](rust/README.md).

## Run the app

Run `dist/Stillframe-1.6.1-x64-portable.exe` to open the app without installation.

The Windows x64 portable build is unsigned.

## Use it

1. Drag image files from Windows Explorer into the gallery. A vertical bar between images shows where they will be inserted. You can add images from multiple folders, or click **Add images** to select individual files.
2. Drag image cards into the order you want; the same vertical bar shows where the card will move.
3. Set **Time per image** in seconds. Values from 1 to 3,600 are accepted, including decimals.
4. Choose whether to **Repeat slideshow**.
5. Click **Launch slideshow**.

The thumbnail gallery uses the available window area. Every card stays the same size. Use **Thumbnail size** above the gallery to choose a width from 160 to 360 pixels; your choice is saved and restored on the next launch, even before adding images. Larger collections scroll inside the gallery while the launch controls stay visible.

Double-click an image thumbnail to view it fullscreen. Use **Left/Right Arrow** to view the previous or next image in the current sequence. Navigation stops at the first and last images. Images stay on screen until you navigate or press **Escape** to return to the workspace, with your sequence order and settings preserved.

The app remembers the organizer window's size and whether it was maximized. Your next launch restores that size, adjusted to fit the current screen when needed.

During playback, **Space** pauses/resumes, **Left/Right** changes images, and **Escape** returns to the organizer. Pausing briefly shows a **Paused** message; playback stays paused after the message disappears. The controls are hidden initially. Move the mouse near the top edge to show the bar at the top; it stays visible while you use it and hides again when the pointer moves away. With repeat off, the slideshow holds the last image when finished; Space replays it from the beginning.

The app displays images in their original proportions against a black background. Playback opens on the display containing the organizer and keeps that display awake until you exit.

Supported formats: JPG/JPEG, PNG, WebP, GIF, BMP, and AVIF. Files dropped into the gallery are inserted at the vertical bar in the order received. Hold new files or an existing card near the gallery's top or bottom edge to scroll while dragging. **Add images** and the top drop area append new images to the end. Dropping a folder does not import its contents. Duplicate files are skipped; files with the same name in different folders are separate images.

Your image paths, chosen order, exclusions, thumbnail size, duration, and repeat setting are saved locally and restored on the next launch. Existing saved folder collections are migrated automatically.

Use **Saved sequences** to keep multiple named slideshows. **New sequence** creates a named empty sequence that you can fill with images later. **Save as** creates a named copy of the current images and settings. The active sequence name appears above the gallery. Adding, removing, reordering images, or changing the time per image, repeat setting, or thumbnail size automatically saves that active sequence, including when its last image is removed. The app remembers the active sequence across restarts.

Selecting a saved sequence immediately loads its images and settings and makes it active for editing. Changes to the previous sequence finish saving before the switch. Use **Play saved** to start fullscreen playback. Empty sequences can be selected and edited; add an image to enable playback. **Delete** removes only the saved sequence and keeps the current images open.

Saved sequences remain on this computer across app restarts and reference your original files. Keep those files at their original locations. Loading skips unavailable images and reports how many are missing; the saved sequence keeps its references so restoring those files makes them available again. If none of its images are available, the current collection stays open.

Previews display the original image files scaled to fit the cards. The app does not generate, write, or store thumbnail image files, and never renames, moves, modifies, or deletes your original images. Only slideshow settings and references to the original files are saved. Removing a card excludes it from playback. Drop an excluded image again to add it back, or use **Reset order** to restore all imported images in natural filename order (`image 2` before `image 10`).

## Develop

Requires Node.js 22.12 or newer and npm.

```powershell
npm install
npm start
```

`npm start` opens the desktop window and keeps the terminal running until you close the app. Use Ctrl+C to stop it from the terminal.

The install step downloads the Electron runtime. All application code is in `src/`; no web server or external service is required.

```powershell
npm run check
npm test
npm run test:e2e
npm run test:startup
npm run build
```

`npm run build` creates the Windows x64 portable executable only. `npm run build:dir` creates an unpacked app in `dist/win-unpacked/` for development. Electron integration tests use disposable image fixtures and isolated settings, then save visual checkpoints in `artifacts/`.

`npm run test:startup` checks the actual development launcher and its native window visibility on Windows.

To run the same integration checks against the packaged app:

```powershell
$env:STILLFRAME_ELECTRON_EXECUTABLE = '.\dist\win-unpacked\Stillframe.exe'
npm run test:e2e
Remove-Item Env:STILLFRAME_ELECTRON_EXECUTABLE
```

The organizer and player run in isolated, sandboxed renderer processes with a narrow preload API. Dropped files are resolved through Electron's file API and validated in the main process. Image requests are restricted to registered original files.
