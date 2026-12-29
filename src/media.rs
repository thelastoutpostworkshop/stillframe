use eframe::egui::{self, ColorImage, TextureHandle, TextureOptions};
use image::codecs::{gif::GifDecoder, png::PngDecoder, webp::WebPDecoder};
use image::metadata::{LoopCount, Orientation};
use image::{AnimationDecoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader, RgbaImage};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::BufReader;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};
use std::time::{Duration, Instant, SystemTime};

const MIB: usize = 1024 * 1024;
const THUMBNAIL_BUDGET: usize = 48 * MIB;
const FULLSCREEN_BUDGET: usize = 144 * MIB;
const ANIMATION_BUDGET: usize = 44 * MIB;
const MAX_FULLSCREEN_SIDE: u32 = 4096;
const MAX_ANIMATION_SIDE: u32 = 1280;
const MAX_SOURCE_SIDE: u32 = 32_768;
const MAX_SOURCE_PIXELS: u64 = 96_000_000;

pub enum ImageState {
    Loading,
    Ready(TextureHandle),
    Failed(String),
}

pub struct ImageCache {
    thumbnails: TextureCache,
    fullscreen: TextureCache,
    active_full: Option<CacheKey>,
    active_checked: bool,
}

impl Default for ImageCache {
    fn default() -> Self {
        Self {
            thumbnails: TextureCache::new("thumbnail", 12, 256, THUMBNAIL_BUDGET, false),
            fullscreen: TextureCache::new("fullscreen", 3, 5, FULLSCREEN_BUDGET, true),
            active_full: None,
            active_checked: false,
        }
    }
}

impl ImageCache {
    pub fn thumbnail(&mut self, ctx: &egui::Context, path: &Path, size: u32) -> ImageState {
        let pixels = (size as f32 * ctx.pixels_per_point()).ceil() as u32;
        let size = pixels.clamp(1, 1024).next_power_of_two().max(128);
        let max_side = size.min(ctx.input(|input| input.max_texture_side) as u32);
        self.thumbnails
            .request(ctx, CacheKey::new(path, max_side), false, true)
    }

    pub fn full(&mut self, ctx: &egui::Context, path: &Path) -> ImageState {
        let key = Self::fullscreen_key(ctx, path);
        let changed = self.active_full.as_ref() != Some(&key);
        if changed {
            self.active_full = Some(key.clone());
            self.active_checked = false;
        }
        let state = self
            .fullscreen
            .request(ctx, key, !self.active_checked, true);
        self.active_checked = !matches!(&state, ImageState::Loading);
        state
    }

    pub fn preload_full(&mut self, ctx: &egui::Context, path: &Path) {
        let key = Self::fullscreen_key(ctx, path);
        self.fullscreen.request(ctx, key, false, false);
    }

    pub fn reset_full_playback(&mut self) {
        self.active_full = None;
    }

    fn fullscreen_key(ctx: &egui::Context, path: &Path) -> CacheKey {
        let max_side = MAX_FULLSCREEN_SIDE.min(ctx.input(|input| input.max_texture_side) as u32);
        CacheKey::new(path, max_side)
    }
}

#[derive(Clone, Eq, Hash, PartialEq)]
struct CacheKey {
    path: PathBuf,
    max_side: u32,
}

impl CacheKey {
    fn new(path: &Path, max_side: u32) -> Self {
        Self {
            path: path.to_path_buf(),
            max_side,
        }
    }
}

#[derive(Eq, PartialEq)]
struct FileStamp {
    len: u64,
    modified: Option<SystemTime>,
}

fn file_stamp(path: &Path) -> Option<FileStamp> {
    let metadata = fs::metadata(path).ok()?;
    metadata.is_file().then(|| FileStamp {
        len: metadata.len(),
        modified: metadata.modified().ok(),
    })
}

struct Request {
    key: CacheKey,
    ctx: egui::Context,
    viewport: egui::ViewportId,
}

struct Loaded {
    key: CacheKey,
    stamp: Option<FileStamp>,
    image: Result<DecodedImage, String>,
}

struct CacheEntry {
    stamp: Option<FileStamp>,
    image: Result<RenderedImage, String>,
    access: u64,
    bytes: usize,
}

struct TextureCache {
    requests: Option<SyncSender<Request>>,
    replies: Receiver<Loaded>,
    pending: HashSet<CacheKey>,
    entries: HashMap<CacheKey, CacheEntry>,
    access: u64,
    bytes: usize,
    capacity: usize,
    budget: usize,
}

impl TextureCache {
    fn new(name: &str, queued: usize, capacity: usize, budget: usize, animate: bool) -> Self {
        let (send, requests) = sync_channel::<Request>(queued);
        let (replies, recv) = sync_channel(2);
        let worker = std::thread::Builder::new()
            .name(format!("stillframe-{name}"))
            .spawn(move || {
                while let Ok(Request { key, ctx, viewport }) = requests.recv() {
                    let stamp = file_stamp(&key.path);
                    let image =
                        std::panic::catch_unwind(|| decode(&key.path, key.max_side, animate))
                            .unwrap_or_else(|_| {
                                Err("The image decoder could not read this file.".into())
                            });
                    if replies.send(Loaded { key, stamp, image }).is_err() {
                        break;
                    }
                    ctx.request_repaint_of(viewport);
                }
            });
        Self {
            requests: worker.ok().map(|_| send),
            replies: recv,
            pending: HashSet::new(),
            entries: HashMap::new(),
            access: 0,
            bytes: 0,
            capacity,
            budget,
        }
    }

    fn request(
        &mut self,
        ctx: &egui::Context,
        key: CacheKey,
        start: bool,
        display: bool,
    ) -> ImageState {
        self.collect(ctx);
        if start
            && self
                .entries
                .get(&key)
                .is_some_and(|entry| entry.stamp != file_stamp(&key.path))
        {
            self.remove(&key);
        }

        if let Some(entry) = self.entries.get_mut(&key) {
            self.access += 1;
            entry.access = self.access;
            return match &mut entry.image {
                Ok(image) => {
                    if display {
                        image.tick(ctx, start);
                    }
                    ImageState::Ready(image.texture.clone())
                }
                Err(error) => ImageState::Failed(error.clone()),
            };
        }
        if self.pending.contains(&key) {
            // A preload may have been queued in a viewport that no longer exists.
            if display {
                ctx.request_repaint_after(Duration::from_millis(60));
            }
            return ImageState::Loading;
        }
        let Some(requests) = &self.requests else {
            return ImageState::Failed("The image loader could not start.".into());
        };
        let request = Request {
            key: key.clone(),
            ctx: ctx.clone(),
            viewport: ctx.viewport_id(),
        };
        match requests.try_send(request) {
            Ok(()) => {
                self.pending.insert(key);
                ImageState::Loading
            }
            Err(TrySendError::Full(_)) => {
                ctx.request_repaint_after(Duration::from_millis(40));
                ImageState::Loading
            }
            Err(TrySendError::Disconnected(_)) => {
                ImageState::Failed("The image loader stopped.".into())
            }
        }
    }

    fn collect(&mut self, ctx: &egui::Context) {
        while let Ok(Loaded { key, stamp, image }) = self.replies.try_recv() {
            self.pending.remove(&key);
            let bytes = image.as_ref().map_or(0, DecodedImage::bytes);
            while self.entries.len() >= self.capacity || self.bytes + bytes > self.budget {
                let Some(oldest) = self
                    .entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.access)
                    .map(|(key, _)| key.clone())
                else {
                    break;
                };
                self.remove(&oldest);
            }
            let image = image.map(|image| RenderedImage::new(ctx, &key.path, image));
            self.access += 1;
            self.bytes += bytes;
            self.entries.insert(
                key,
                CacheEntry {
                    stamp,
                    image,
                    access: self.access,
                    bytes,
                },
            );
        }
    }

    fn remove(&mut self, key: &CacheKey) {
        if let Some(entry) = self.entries.remove(key) {
            self.bytes -= entry.bytes;
        }
    }
}

enum DecodedImage {
    Still(ColorImage),
    Animated(Animation),
}

impl DecodedImage {
    fn bytes(&self) -> usize {
        match self {
            Self::Still(image) => image.pixels.len() * 4,
            Self::Animated(animation) => {
                // Account for the GPU texture plus the retained decoded frames.
                let first_bytes = animation.frames[0].image.pixels.len() * 4;
                first_bytes
                    + animation
                        .frames
                        .iter()
                        .map(|frame| frame.image.pixels.len() * 4)
                        .sum::<usize>()
            }
        }
    }
}

struct TimedFrame {
    image: ColorImage,
    ends_at_ms: u64,
}

struct Animation {
    frames: Vec<TimedFrame>,
    loop_count: LoopCount,
}

impl Animation {
    fn position(&self, elapsed_ms: u64) -> (usize, Option<Duration>) {
        let duration = self.frames.last().expect("nonempty animation").ends_at_ms;
        if let LoopCount::Finite(count) = self.loop_count {
            if elapsed_ms / duration >= u64::from(count.get()) {
                return (self.frames.len() - 1, None);
            }
        }
        let phase = elapsed_ms % duration;
        let index = self
            .frames
            .partition_point(|frame| frame.ends_at_ms <= phase);
        let until_next = Duration::from_millis(self.frames[index].ends_at_ms - phase);
        (index, Some(until_next))
    }
}

struct RenderedImage {
    texture: TextureHandle,
    animation: Option<Animation>,
    started_at: Option<Instant>,
    frame_index: usize,
}

impl RenderedImage {
    fn new(ctx: &egui::Context, path: &Path, image: DecodedImage) -> Self {
        let (first_frame, animation) = match image {
            DecodedImage::Still(image) => (image, None),
            DecodedImage::Animated(animation) => {
                (animation.frames[0].image.clone(), Some(animation))
            }
        };
        let texture = ctx.load_texture(path.to_string_lossy(), first_frame, TextureOptions::LINEAR);
        Self {
            texture,
            animation,
            started_at: None,
            frame_index: 0,
        }
    }

    fn tick(&mut self, ctx: &egui::Context, restart: bool) {
        let Some(animation) = &self.animation else {
            return;
        };
        if restart {
            self.started_at = None;
        }
        let start = self.started_at.get_or_insert_with(Instant::now);
        let (index, next) = animation.position(start.elapsed().as_millis() as u64);
        if index != self.frame_index {
            self.texture.set(
                animation.frames[index].image.clone(),
                TextureOptions::LINEAR,
            );
            self.frame_index = index;
        }
        if let Some(next) = next {
            ctx.request_repaint_after(next);
        }
    }
}

fn decode(path: &Path, max_side: u32, animate: bool) -> Result<DecodedImage, String> {
    let reader = ImageReader::open(path)
        .and_then(ImageReader::with_guessed_format)
        .map_err(|error| error.to_string())?;
    let format = reader.format();
    let source = reader.into_inner();
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_SOURCE_SIDE);
    limits.max_image_height = Some(MAX_SOURCE_SIDE);
    match format {
        Some(ImageFormat::Avif) => decode_avif(source, max_side),
        Some(ImageFormat::Gif) => {
            let mut decoder = GifDecoder::new(source).map_err(|error| error.to_string())?;
            decoder
                .set_limits(limits)
                .map_err(|error| error.to_string())?;
            check_size(decoder.dimensions())?;
            decode_frames(decoder, Orientation::NoTransforms, max_side, animate)
        }
        Some(ImageFormat::Png) => {
            let mut decoder =
                PngDecoder::with_limits(source, limits).map_err(|error| error.to_string())?;
            if decoder.is_apng().map_err(|error| error.to_string())? {
                check_size(decoder.dimensions())?;
                let orientation = decoder.orientation().map_err(|error| error.to_string())?;
                let animation = decoder.apng().map_err(|error| error.to_string())?;
                decode_frames(animation, orientation, max_side, animate)
            } else {
                decode_still(decoder, max_side)
            }
        }
        Some(ImageFormat::WebP) => {
            let mut decoder = WebPDecoder::new(source).map_err(|error| error.to_string())?;
            decoder
                .set_limits(limits)
                .map_err(|error| error.to_string())?;
            if decoder.has_animation() {
                check_size(decoder.dimensions())?;
                let orientation = decoder.orientation().map_err(|error| error.to_string())?;
                decode_frames(decoder, orientation, max_side, animate)
            } else {
                decode_still(decoder, max_side)
            }
        }
        Some(format @ (ImageFormat::Jpeg | ImageFormat::Bmp)) => {
            let mut reader = ImageReader::with_format(source, format);
            reader.limits(limits);
            let decoder = reader.into_decoder().map_err(|error| error.to_string())?;
            decode_still(decoder, max_side)
        }
        _ => Err("The file is not a recognized image format.".into()),
    }
}

fn check_size((width, height): (u32, u32)) -> Result<(), String> {
    let pixels = u64::from(width) * u64::from(height);
    if pixels == 0
        || pixels > MAX_SOURCE_PIXELS
        || width > MAX_SOURCE_SIDE
        || height > MAX_SOURCE_SIDE
    {
        Err("The image dimensions exceed the loader's supported size.".into())
    } else {
        Ok(())
    }
}

fn decode_still(mut decoder: impl ImageDecoder, max_side: u32) -> Result<DecodedImage, String> {
    check_size(decoder.dimensions())?;
    let orientation = decoder.orientation().map_err(|error| error.to_string())?;
    let image = DynamicImage::from_decoder(decoder).map_err(|error| error.to_string())?;
    Ok(DecodedImage::Still(to_color_image(
        image,
        orientation,
        max_side,
    )))
}

fn to_color_image(mut image: DynamicImage, orientation: Orientation, max_side: u32) -> ColorImage {
    image.apply_orientation(orientation);
    let max_side = max_side.max(1);
    if image.width().max(image.height()) > max_side {
        image = image.thumbnail(max_side, max_side);
    }
    let rgba = image.into_rgba8();
    ColorImage::from_rgba_unmultiplied(
        [rgba.width() as usize, rgba.height() as usize],
        rgba.as_raw(),
    )
}

fn decode_frames<'a>(
    decoder: impl AnimationDecoder<'a>,
    orientation: Orientation,
    max_side: u32,
    animate: bool,
) -> Result<DecodedImage, String> {
    let loop_count = decoder.loop_count();
    let mut source = decoder.into_frames().peekable();
    let first = source
        .next()
        .ok_or("The image does not contain any frames.")?
        .map_err(|error| error.to_string())?;
    if !animate || source.peek().is_none() {
        let image = DynamicImage::ImageRgba8(first.into_buffer());
        return Ok(DecodedImage::Still(to_color_image(
            image,
            orientation,
            max_side,
        )));
    }

    let max_side = max_side.min(MAX_ANIMATION_SIDE);
    let mut ends_at_ms = frame_delay_ms(first.delay());
    let first_image = to_color_image(
        DynamicImage::ImageRgba8(first.into_buffer()),
        orientation,
        max_side,
    );
    let max_frames = (ANIMATION_BUDGET / (first_image.pixels.len() * 4)).clamp(2, 512);
    let mut frames = vec![TimedFrame {
        image: first_image,
        ends_at_ms,
    }];
    let mut stride = 1;

    for (index, frame) in source.enumerate() {
        let frame = frame.map_err(|error| error.to_string())?;
        let index = index + 1;
        ends_at_ms += frame_delay_ms(frame.delay());
        if index % stride == 0 && frames.len() == max_frames {
            // Sample long animations to fit the cache while keeping their full running time.
            let mut sampled = Vec::with_capacity(frames.len().div_ceil(2));
            for (index, frame) in frames.into_iter().enumerate() {
                if index % 2 == 0 {
                    sampled.push(frame);
                } else if let Some(previous) = sampled.last_mut() {
                    previous.ends_at_ms = frame.ends_at_ms;
                }
            }
            frames = sampled;
            stride *= 2;
        }
        if index % stride == 0 {
            let image = to_color_image(
                DynamicImage::ImageRgba8(frame.into_buffer()),
                orientation,
                max_side,
            );
            frames.push(TimedFrame { image, ends_at_ms });
        } else if let Some(previous) = frames.last_mut() {
            previous.ends_at_ms = ends_at_ms;
        }
    }

    if frames.len() == 1 {
        Ok(DecodedImage::Still(frames.remove(0).image))
    } else {
        Ok(DecodedImage::Animated(Animation { frames, loop_count }))
    }
}

fn frame_delay_ms(delay: image::Delay) -> u64 {
    let (numerator, denominator) = delay.numer_denom_ms();
    let ms = u64::from(numerator).div_ceil(u64::from(denominator));
    if ms < 10 { 100 } else { ms }
}

fn decode_avif(mut source: BufReader<File>, max_side: u32) -> Result<DecodedImage, String> {
    use avif_decode::Image;
    let source = avif_decode::Decoder::from_reader(&mut source)
        .and_then(avif_decode::Decoder::to_image)
        .map_err(|error| error.to_string())?;
    macro_rules! convert {
        ($image:expr, $convert:expr) => {{
            let width = $image.width() as u32;
            let height = $image.height() as u32;
            check_size((width, height))?;
            let pixels = $image.pixels().flat_map($convert).collect();
            RgbaImage::from_raw(width, height, pixels)
        }};
    }
    let byte = |channel: u16| ((u32::from(channel) + 128) / 257) as u8;
    let rgba = match source {
        Image::Rgb8(image) => convert!(image, |p| [p.r, p.g, p.b, u8::MAX]),
        Image::Rgba8(image) => convert!(image, |p| [p.r, p.g, p.b, p.a]),
        Image::Gray8(image) => convert!(image, |p| {
            let gray = p.value();
            [gray, gray, gray, u8::MAX]
        }),
        Image::Rgb16(image) => convert!(image, |p| [byte(p.r), byte(p.g), byte(p.b), u8::MAX]),
        Image::Rgba16(image) => convert!(image, |p| [byte(p.r), byte(p.g), byte(p.b), byte(p.a)]),
        Image::Gray16(image) => convert!(image, |p| {
            let gray = byte(p.value());
            [gray, gray, gray, u8::MAX]
        }),
    }
    .ok_or("Invalid AVIF pixel data.")?;
    Ok(DecodedImage::Still(to_color_image(
        DynamicImage::ImageRgba8(rgba),
        Orientation::NoTransforms,
        max_side,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::codecs::gif::{GifEncoder, Repeat};
    use image::{Delay, Frame, Rgba};

    // Solid red 4×2 AVIF generated for this test from an RGB image.
    const RED_AVIF: &[u8] = b"\
    \x00\x00\x00\x20\x66\x74\x79\x70\x61\x76\x69\x66\x00\x00\x00\x00\
    \x61\x76\x69\x66\x6d\x69\x66\x31\x6d\x69\x61\x66\x4d\x41\x31\x41\
    \x00\x00\x00\xeb\x6d\x65\x74\x61\x00\x00\x00\x00\x00\x00\x00\x21\
    \x68\x64\x6c\x72\x00\x00\x00\x00\x00\x00\x00\x00\x70\x69\x63\x74\
    \x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\
    \x0e\x70\x69\x74\x6d\x00\x00\x00\x00\x00\x01\x00\x00\x00\x1e\x69\
    \x6c\x6f\x63\x00\x00\x00\x00\x44\x00\x00\x01\x00\x01\x00\x00\x00\
    \x01\x00\x00\x01\x13\x00\x00\x00\x20\x00\x00\x00\x28\x69\x69\x6e\
    \x66\x00\x00\x00\x00\x00\x01\x00\x00\x00\x1a\x69\x6e\x66\x65\x02\
    \x00\x00\x00\x00\x01\x00\x00\x61\x76\x30\x31\x43\x6f\x6c\x6f\x72\
    \x00\x00\x00\x00\x6a\x69\x70\x72\x70\x00\x00\x00\x4b\x69\x70\x63\
    \x6f\x00\x00\x00\x14\x69\x73\x70\x65\x00\x00\x00\x00\x00\x00\x00\
    \x04\x00\x00\x00\x02\x00\x00\x00\x10\x70\x69\x78\x69\x00\x00\x00\
    \x00\x03\x08\x08\x08\x00\x00\x00\x0c\x61\x76\x31\x43\x81\x20\x00\
    \x00\x00\x00\x00\x13\x63\x6f\x6c\x72\x6e\x63\x6c\x78\x00\x01\x00\
    \x0d\x00\x06\x80\x00\x00\x00\x17\x69\x70\x6d\x61\x00\x00\x00\x00\
    \x00\x00\x00\x01\x00\x01\x04\x01\x02\x83\x04\x00\x00\x00\x28\x6d\
    \x64\x61\x74\x12\x00\x0a\x08\x38\x04\x3b\x08\x08\x68\x34\x80\x32\
    \x12\x10\x00\x00\x00\x0f\xfa\x40\x45\x39\xb1\xea\x4c\x0c\x34\xa7\
    \xb3\x65\x0b";

    #[test]
    fn decodes_avif_still_images() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("red.avif");
        fs::write(&path, RED_AVIF).unwrap();
        let DecodedImage::Still(image) = decode(&path, 4096, true).unwrap() else {
            panic!("expected a still image");
        };
        assert_eq!(image.size, [4, 2]);
        assert!(
            image.pixels.iter().all(|pixel| pixel.r() > 240
                && pixel.g() < 10
                && pixel.b() < 10
                && pixel.a() == 255)
        );
    }

    #[test]
    fn decoding_an_animated_gif_keeps_its_colors_and_delays() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("colors.gif");
        let mut encoder = GifEncoder::new(File::create(&path).unwrap());
        encoder.set_repeat(Repeat::Infinite).unwrap();
        for (color, delay) in [([255, 0, 0, 255], 70), ([0, 0, 255, 255], 130)] {
            let image = RgbaImage::from_pixel(8, 4, Rgba(color));
            encoder
                .encode_frame(Frame::from_parts(
                    image,
                    0,
                    0,
                    Delay::from_numer_denom_ms(delay, 1),
                ))
                .unwrap();
        }
        drop(encoder);
        let DecodedImage::Animated(animation) = decode(&path, 4, true).unwrap() else {
            panic!("expected an animated image");
        };
        assert_eq!(animation.frames[0].image.size, [4, 2]);
        assert_eq!(animation.frames[0].image.pixels[0], egui::Color32::RED);
        assert_eq!(animation.frames[1].image.pixels[0], egui::Color32::BLUE);
        assert_eq!(animation.position(20), (0, Some(Duration::from_millis(50))));
        assert_eq!(
            animation.position(70),
            (1, Some(Duration::from_millis(130)))
        );
        assert_eq!(
            animation.position(200),
            (0, Some(Duration::from_millis(70)))
        );
        assert!(matches!(
            decode(&path, 4, false).unwrap(),
            DecodedImage::Still(_)
        ));
    }
}
