use super::*;

pub struct MissingFolder {
    pub path: PathBuf,
    pub count: usize,
}

pub struct ImageScan {
    pub folders: Vec<MissingFolder>,
    // Keep missing IDs so a scan can also refresh the active gallery.
    paths: HashMap<String, Option<PathBuf>>,
}

impl ImageScan {
    pub fn into_available_paths(self) -> Vec<PathBuf> {
        self.paths.into_values().flatten().collect()
    }
}

pub struct RelinkReport {
    pub images: usize,
    pub sequences: usize,
    pub remaining: usize,
}

impl Workspace {
    fn referenced_paths<'a>(&'a self, catalog: &'a Catalog) -> impl Iterator<Item = &'a PathBuf> {
        self.selected_images().map(|image| &image.path).chain(
            catalog
                .sequences
                .iter()
                .flat_map(|sequence| &sequence.file_paths),
        )
    }

    pub fn scan_images(&self) -> Result<ImageScan, String> {
        let catalog = self.read_catalog()?;
        let mut folders = HashMap::new();
        let mut paths = HashMap::new();
        for path in self.referenced_paths(&catalog) {
            let std::collections::hash_map::Entry::Vacant(entry) = paths.entry(image_id(path))
            else {
                continue;
            };
            let present = path.is_file();
            entry.insert(present.then(|| path.clone()));
            if !present && let Some(parent) = path.parent() {
                let folder = folders
                    .entry(image_id(parent))
                    .or_insert_with(|| MissingFolder {
                        path: parent.to_owned(),
                        count: 0,
                    });
                folder.count += 1;
            }
        }
        let mut folders: Vec<_> = folders.into_values().collect();
        folders.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(ImageScan { folders, paths })
    }

    pub fn apply_scan(&mut self, scan: &ImageScan) {
        for image in &mut self.images {
            if let Some(path) = scan.paths.get(&image.id) {
                image.available = path.is_some();
            }
        }
    }

    pub fn relink_folder(&mut self, old: &Path, new: &Path) -> Result<RelinkReport, String> {
        if !new.is_absolute() || !new.is_dir() {
            return Err("The selected folder is unavailable. Choose another folder.".into());
        }
        let catalog = self.read_catalog()?;
        let source = image_id(old);
        let mut seen = HashSet::new();
        let mut matches = HashMap::new();
        let mut unmatched = HashSet::new();
        for path in self.referenced_paths(&catalog) {
            let id = image_id(path);
            if !seen.insert(id.clone())
                || path
                    .parent()
                    .is_none_or(|parent| image_id(parent) != source)
                || path.is_file()
            {
                continue;
            }
            if let Some(image) = path
                .file_name()
                .and_then(|name| resolve_image(&new.join(name)))
            {
                matches.insert(id, image);
            } else {
                unmatched.insert(id);
            }
        }

        let mut linked = HashSet::new();
        let mut replace = |paths: &mut [PathBuf]| {
            // A target already used by this sequence must not appear a second time.
            let mut used: HashSet<_> = paths.iter().map(|path| image_id(path)).collect();
            let mut changed = false;
            for path in paths {
                let id = image_id(path);
                if let Some(image) = matches.get(&id) {
                    if used.insert(image.id.clone()) {
                        path.clone_from(&image.path);
                        linked.insert(id);
                        changed = true;
                    } else {
                        unmatched.insert(id);
                    }
                }
            }
            changed
        };

        let mut next = self.clone();
        next.sequences.clone_from(&catalog.sequences);
        let mut sequences = 0;
        for sequence in &mut next.sequences {
            if replace(&mut sequence.file_paths) {
                sequence.mark_updated();
                sequences += 1;
            }
        }

        let mut selected = self.selected_paths();
        if replace(&mut selected) {
            let selected_ids: HashSet<_> = self.ordered_ids.iter().collect();
            let excluded = self
                .images
                .iter()
                .filter(|image| !selected_ids.contains(&image.id));
            next.replace_images(selected.iter().filter_map(|path| image_reference(path)));
            next.ordered_ids = next.images.iter().map(|image| image.id.clone()).collect();
            for image in excluded {
                let image = matches.get(&image.id).unwrap_or(image);
                if !next.positions.contains_key(&image.id) {
                    next.insert_image(image.clone());
                }
            }
        }
        if !linked.is_empty() {
            self.commit(next, Some(&catalog), true)?;
        }
        Ok(RelinkReport {
            images: linked.len(),
            sequences,
            remaining: unmatched.len(),
        })
    }
}
