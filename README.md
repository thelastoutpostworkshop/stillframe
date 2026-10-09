# Stillframe

A Windows Electron app for arranging a folder of images and playing them fullscreen.

## Run the app

The Windows x64 build produces two files in `dist/`:

- `Stillframe-1.0.0-x64-setup.exe`: installs the app and creates Start menu and desktop shortcuts.
- `Stillframe-1.0.0-x64-portable.exe`: runs without installation.

The builds are unsigned.

## Use it

1. Click **Choose image folder** and select a folder.
2. Drag image cards into the order you want, or use each card's left/right buttons.
3. Set **Time per image** in seconds. Values from 1 to 3,600 are accepted, including decimals.
4. Choose whether to **Repeat slideshow**.
5. Click **Launch slideshow**.

During playback, **Space** pauses/resumes, **Left/Right** changes images, and **Escape** returns to the organizer. Controls appear when you move the mouse. With repeat off, the slideshow holds the last image when finished; Space replays it from the beginning.

The app displays images in their original proportions against a black background. Playback opens on the display containing the organizer and keeps that display awake until you exit.

Supported formats: JPG/JPEG, PNG, WebP, GIF, BMP, and AVIF. Only files directly inside the selected folder are included. Images initially sort by filename using natural numeric order (`image 2` before `image 10`).

Your chosen folder, image order, exclusions, duration, and repeat setting are saved locally and restored on the next launch. The app never renames, moves, or deletes your original images. Removing a card excludes it from playback. **Reset order** restores all imported images in filename order. **Reload collection** rescans the folder, adds new images, and brings excluded images back while preserving the order of the remaining cards.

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

`npm run build` creates the Windows x64 installer and portable executable. `npm run build:dir` creates an unpacked app in `dist/win-unpacked/`. Electron integration tests use disposable image fixtures and isolated settings, then save visual checkpoints in `artifacts/`.

`npm run test:startup` checks the actual development launcher and its native window visibility on Windows.

To run the same integration checks against the packaged app:

```powershell
$env:STILLFRAME_ELECTRON_EXECUTABLE = '.\dist\win-unpacked\Stillframe.exe'
npm run test:e2e
Remove-Item Env:STILLFRAME_ELECTRON_EXECUTABLE
```

The organizer and player run in isolated, sandboxed renderer processes with a narrow preload API. Image requests are restricted to files registered from the selected folder. Folder access and preferences are handled in the main process.
