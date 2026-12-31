# Stillframe

Stillframe is a native Windows app written in Rust for organizing images and playing fullscreen slideshows.

If you have the prebuilt release, open `dist/Stillframe-Rust-1.6.12-x64-portable.exe`. The portable build is unsigned and runs directly on Windows x64.

## Build from source

Use Rust 1.98 or later, the Windows C++ Build Tools with a Windows SDK for the default MSVC toolchain, and [NASM](https://www.nasm.us/) on `PATH`. NASM assembles the AVIF decoder’s SIMD routines at build time.

From the repository root, run the tests and build the portable executable.

```powershell
cargo test --locked
cargo build --locked --release
.\target\release\stillframe.exe
```

You can run `stillframe.exe` from any folder. To launch a development build, run `cargo run --locked` from the repository root.

## Use the organizer

Drag image files from Explorer or use **Add images**. While dragging over the gallery, the insertion marker shows where the files or reordered card will go. Set **Time per image** and **Repeat slideshow** in the top bar, then click **Launch slideshow** to play the images in the gallery. Double-click a card to preview the sequence manually. Use the arrow keys to navigate, **Space** to pause or resume a timed slideshow, and **Esc** to return to the organizer.

Click **Shuffle all sequences** to play images from the current gallery and every saved sequence in random order. Each pass skips missing files and shows each file once, even if it belongs to several sequences. The player uses the current **Time per image** setting and reshuffles for each pass when **Repeat slideshow** is on. Your gallery and saved sequences stay in their original order.

Click **Remove** on an image card to remove it from the active sequence. The original file stays in its folder.

Click a row in **Saved sequences** to switch sequences. Drag rows into the order you want. Stillframe remembers the new order. Each row shows its image count, and a check mark identifies the active sequence. A taller window shows more rows. Scroll the list to see the rest.

To rename a saved sequence, click **Rename** in the top bar, choose the sequence if needed, enter its new name, and click **Rename sequence**. **Delete saved sequence** in the top bar opens a confirmation for the active sequence.

The gallery works with JPEG, PNG, BMP, GIF, WebP, and AVIF. Fullscreen playback animates GIF, WebP, and APNG. AVIF is displayed as a still image. Gallery thumbnails show a still frame generated in memory from the original file.

## Find moved images

Click **Locate missing images** in the sidebar. Next to the original folder, click **Choose folder…** and select the folder that now contains the images. Stillframe updates missing links in the current slideshow and every saved sequence that used that original folder. You can do this even when none of the images in a saved sequence will open.

Stillframe matches filenames directly inside the chosen folder. It leaves working links alone, skips duplicates, and keeps unmatched paths for another attempt. If you combined several original folders, choose the same destination for each one. Image files stay where you put them.

## Existing sequences and settings

Stillframe stores your workspace, saved sequences, and window settings in `%APPDATA%\Stillframe Rust`. When it first creates this folder, it copies any existing settings and sequences from `%APPDATA%\stillframe`. The original settings stay in place.

Set `STILLFRAME_RUST_USER_DATA` to a different directory to run with isolated settings for development or testing.
