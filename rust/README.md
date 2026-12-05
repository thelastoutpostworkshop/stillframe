# Stillframe for Windows in Rust

Open `../dist/Stillframe-Rust-1.6.8-x64-portable.exe` if you have the prebuilt release. The portable build is unsigned and runs directly on Windows x64.

## Build from source

Use Rust 1.98 or later, the Windows C++ Build Tools with a Windows SDK for the default MSVC toolchain, and [NASM](https://www.nasm.us/) on `PATH`. NASM assembles the AVIF decoder’s SIMD routines at build time.

From the `rust` directory, run the tests and build the portable executable.

```powershell
cargo test --locked
cargo build --locked --release
```

The release executable is `target/release/stillframe.exe`. You can run it from any folder. It uses the Windows desktop APIs and has no Node.js, Electron, or WebView runtime requirement.

## Use the organizer

Drag image files from Explorer or use **Add images**. While dragging over the gallery, the insertion marker shows where the files or reordered card will go. Set **Time per image** and **Repeat slideshow** in the top bar, then click **Launch slideshow** to play the images in the gallery. Double-click a card to preview the sequence manually. Use the arrow keys to navigate, **Space** to pause or resume a timed slideshow, and **Esc** to return to the organizer.

Click **Remove** on an image card to remove it from the active sequence. The original file stays in its folder.

Click a row in **Saved sequences** to switch sequences. Drag rows into the order you want. Stillframe remembers the new order. Each row shows its image count, and a check mark identifies the active sequence. A taller window shows more rows. Scroll the list to see the rest.

To rename a saved sequence, click **Rename** in the top bar, choose the sequence if needed, enter its new name, and click **Rename sequence**. **Delete saved sequence** in the top bar opens a confirmation for the active sequence.

The gallery works with JPEG, PNG, BMP, GIF, WebP, and AVIF. Fullscreen playback animates GIF, WebP, and APNG. AVIF is displayed as a still image. Gallery thumbnails show a still frame generated in memory from the original file.

## Existing sequences and settings

On the first launch, the Rust app copies the Electron workspace, saved sequences, and window settings from `%APPDATA%\stillframe` when the files exist. It stores its changes in `%APPDATA%\Stillframe Rust`. Each version can use its own copy during the migration. Both apps reference the original images in their current locations.

Set `STILLFRAME_RUST_USER_DATA` to a different directory to run with isolated settings for development or testing.
