var StockPortalBundle = (function(exports) {
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
	// src/portal/locate.ts
	var SELECTORS = {
		tiles: "[data-t=\"assets-content-grid\"] [role=\"option\"]",
		thumbnail: "img[alt=\"thumbnail\"]",
		pagination: "[data-t=\"core-pagination\"]",
		label: "label",
		checkbox: "input[type=\"checkbox\"]",
		sidePanel: "[data-t=\"content-side-panel\"]",
		categorySelect: "[data-t=\"content-tagger-category-wrapper\"] select[name=\"category\"]",
		categoryButton: "[data-t=\"content-tagger-category-wrapper\"] button[data-t=\"content-tagger-category-select\"]",
		generativeAi: "input#content-tagger-generative-ai-checkbox",
		fictional: "[data-t=\"content-tagger-generative-ai-property-release\"] input#content-tagger-generative-ai-property-release-checkbox",
		saveWork: "button[data-t=\"save-work\"]",
		fileIds: "[data-t=\"asset-sidebar-footer-file-ids\"]",
		submit: "button[data-t=\"submit-moderation-button\"]"
	};
	var SELECT_ALL_TEXT = "Select All";
	/** Thumbnail file names look like `220_F_<file id>_<hash>.jpg`. */
	var THUMBNAIL_ID = /\/\d+_F_(\d+)_[^/?]+\.jpg(?:\?|$)/;
	var FILE_IDS_TEXT = /^File ID\(s\):\s*(\d+(?:\s*,\s*\d+)*)\s*-\s*Original name\(s\):\s*(.+)$/;
	function tileOf(element) {
		const src = element.querySelector(SELECTORS.thumbnail)?.getAttribute("src") ?? "";
		const fileId = THUMBNAIL_ID.exec(src)?.[1];
		if (fileId === void 0) return null;
		return {
			element,
			fileId,
			selected: element.getAttribute("aria-selected") === "true"
		};
	}
	function selectAllOf(doc) {
		return Array.from(doc.querySelectorAll(SELECTORS.label)).find((item) => item.textContent?.trim() === SELECT_ALL_TEXT)?.querySelector(SELECTORS.checkbox) ?? null;
	}
	function categoryOf(doc) {
		const select = doc.querySelector(SELECTORS.categorySelect);
		const button = doc.querySelector(SELECTORS.categoryButton);
		if (!select || !button) return null;
		return {
			select,
			button,
			currentValue: () => select.value || null,
			valueFor: (name) => {
				return Array.from(select.options).find((item) => item.text.trim() === name)?.value || null;
			}
		};
	}
	function fileIdsOf(doc) {
		const text = doc.querySelector(SELECTORS.fileIds)?.textContent?.trim() ?? "";
		const match = FILE_IDS_TEXT.exec(text);
		if (!match) return null;
		const ids = match[1].split(",").map((id) => id.trim());
		if (ids.length === 1) return {
			ids,
			originalNames: [match[2]],
			unverifiedList: false
		};
		const originalNames = match[2].split(",").map((name) => name.trim());
		if (originalNames.length !== ids.length || originalNames.includes("")) return null;
		return {
			ids,
			originalNames,
			unverifiedList: true
		};
	}
	function locatePortal(doc) {
		const tiles = Array.from(doc.querySelectorAll(SELECTORS.tiles)).map(tileOf).filter((tile) => tile !== null);
		const generativeAi = doc.querySelector(SELECTORS.generativeAi);
		return {
			tiles,
			pagination: doc.querySelector(SELECTORS.pagination),
			selectAll: selectAllOf(doc),
			sidePanel: doc.querySelector(SELECTORS.sidePanel),
			category: categoryOf(doc),
			generativeAi,
			fictional: generativeAi?.checked ? doc.querySelector(SELECTORS.fictional) : null,
			saveWork: doc.querySelector(SELECTORS.saveWork),
			fileIds: fileIdsOf(doc),
			hasSubmit: doc.querySelector(SELECTORS.submit) !== null
		};
	}
	function preflightResult(present) {
		const missing = Object.keys(present).filter((name) => !present[name]);
		return {
			ok: missing.length === 0,
			missing
		};
	}
	/** What the uploads page must have before any tile is selected. */
	function preflightPage(doc) {
		const found = locatePortal(doc);
		return preflightResult({
			tiles: found.tiles.length > 0,
			selectAll: found.selectAll !== null
		});
	}
	/**
	* What the side panel must have once a tile is selected. The fictional checkbox is required only
	* while the generative AI one is checked, so run this again after checking it.
	*/
	function preflightPanel(doc) {
		const found = locatePortal(doc);
		return preflightResult({
			sidePanel: found.sidePanel !== null,
			category: found.category !== null,
			generativeAi: found.generativeAi !== null,
			fictional: !found.generativeAi?.checked || found.fictional !== null,
			saveWork: found.saveWork !== null,
			fileIds: found.fileIds !== null
		});
	}
	// src/portal/select.ts
	var sleep$1 = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	var selectedIds = (doc) => locatePortal(doc).tiles.filter((tile) => tile.selected).map((tile) => tile.fileId).sort();
	async function waitUntil(test, timing) {
		const deadline = Date.now() + timing.settleMs;
		for (;;) {
			if (test()) return true;
			if (Date.now() >= deadline) return false;
			await sleep$1(timing.pollMs);
		}
	}
	var tileById = (doc, fileId) => locatePortal(doc).tiles.find((tile) => tile.fileId === fileId);
	async function click(doc, fileId, timing) {
		const tile = tileById(doc, fileId);
		if (!tile) throw new Error(`плитка файла ${fileId} пропала со страницы портала`);
		const before = selectedIds(doc).join();
		tile.element.click();
		if (!await waitUntil(() => selectedIds(doc).join() !== before, timing)) throw new Error(`не удалось переключить выбор файла ${fileId}`);
	}
	/** Gets to a state where exactly this tile is selected, whatever a click does (replace or add). */
	async function isolate(doc, fileId, tiles, timing) {
		for (let attempts = 0; attempts <= tiles + 1; attempts++) {
			const now = selectedIds(doc);
			if (now.length === 1 && now[0] === fileId) return;
			await click(doc, now.includes(fileId) ? now.find((id) => id !== fileId) : fileId, timing);
		}
		throw new Error(`не удалось выбрать только файл ${fileId}`);
	}
	/** The only trustworthy name source: the side panel footer while exactly this one file is selected. */
	async function nameOf(doc, fileId, timing) {
		let name = null;
		if (!await waitUntil(() => {
			const ids = locatePortal(doc).fileIds;
			if (ids?.ids.length !== 1 || ids.ids[0] !== fileId) return false;
			name = ids.originalNames[0];
			return true;
		}, timing) || name === null) throw new Error(`панель портала не показала имя файла ${fileId}`);
		return name;
	}
	/**
	* Selects exactly `names` on the current portal page only; rejects with a readable Error.
	* Tiles show no file name, so names are found by selecting tiles one by one and reading the footer.
	* Never touches Submit or Delete.
	*/
	async function selectFiles(doc, names, steps, timing = {
		settleMs: 1500,
		pollMs: 50
	}) {
		const tiles = locatePortal(doc).tiles;
		const idsByName = /* @__PURE__ */ new Map();
		const ambiguous = /* @__PURE__ */ new Set();
		const wantedNames = new Set(names);
		for (const tile of tiles) {
			if ([...wantedNames].every((name) => idsByName.has(name))) break;
			await isolate(doc, tile.fileId, tiles.length, timing);
			const name = await nameOf(doc, tile.fileId, timing);
			steps.push(`проверен файл ${tile.fileId}: ${name}`);
			if (!wantedNames.has(name)) continue;
			if (idsByName.has(name)) ambiguous.add(name);
			else idsByName.set(name, tile.fileId);
		}
		const missing = names.filter((name) => !idsByName.has(name));
		if (missing.length > 0) throw new Error(`на текущей странице портала нет файлов (ищу только на ней): ${missing.join(", ")}`);
		if (ambiguous.size > 0) throw new Error(`на странице портала несколько файлов с именем: ${[...ambiguous].join(", ")}`);
		const wanted = new Set(idsByName.values());
		const mismatch = () => locatePortal(doc).tiles.find((tile) => tile.selected !== wanted.has(tile.fileId));
		for (let clicks = 0;; clicks++) {
			const next = mismatch();
			if (!next) break;
			if (clicks >= tiles.length * 2) throw new Error("выбор файлов в портале не совпал с запрошенным");
			await click(doc, next.fileId, timing);
			steps.push(`выбор файла ${next.fileId}: ${wanted.has(next.fileId) ? "выбран" : "снят"}`);
		}
		steps.push(`выбрано файлов: ${wanted.size}`);
	}
	// src/portal/fill.ts
	var DEFAULT_TIMING = {
		settleMs: 1500,
		fictionalMs: 5e3,
		pollMs: 50
	};
	var OPTION_LIST = "[role=\"listbox\"]:not([data-t=\"assets-content-grid\"]) [role=\"option\"]";
	var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	async function waitFor(find, timeoutMs, pollMs) {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const found = find();
			if (found) return found;
			if (Date.now() >= deadline) return null;
			await sleep(pollMs);
		}
	}
	function selectCategory(doc) {
		const category = locatePortal(doc).category;
		if (!category) throw new Error("нет выбора категории");
		return category;
	}
	var label = (control) => control.button.textContent?.trim() ?? "";
	function setSelectValue(select, value) {
		const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
		if (!setter) throw new Error("нет нативного setter у select");
		setter.call(select, value);
		select.dispatchEvent(new Event("input", { bubbles: true }));
		select.dispatchEvent(new Event("change", { bubbles: true }));
	}
	function categoryTaken(control, name, value) {
		return control.select.value === value && label(control) === name;
	}
	async function chooseByButton(doc, control, name) {
		control.button.click();
		const option = await waitFor(() => Array.from(doc.querySelectorAll(OPTION_LIST)).find((item) => item.textContent?.trim() === name), DEFAULT_TIMING.settleMs, DEFAULT_TIMING.pollMs);
		if (!option) throw new Error(`в списке категорий нет «${name}»`);
		option.click();
	}
	async function setCategory(doc, name, timing, steps) {
		const control = selectCategory(doc);
		const value = control.valueFor(name);
		if (value === null) throw new Error(`категории «${name}» нет в списке портала`);
		const taken = () => categoryTaken(selectCategory(doc), name, value);
		setSelectValue(control.select, value);
		if (!await waitFor(taken, timing.settleMs, timing.pollMs)) {
			steps.push("select не принял значение, выбираю через список");
			await chooseByButton(doc, selectCategory(doc), name);
			if (!await waitFor(taken, timing.settleMs, timing.pollMs)) {
				const now = selectCategory(doc);
				throw new Error(`категория не установилась: select=${now.select.value}, кнопка «${label(now)}»`);
			}
		}
		steps.push(`категория: ${name}`);
	}
	async function tick(box, what, timing, steps) {
		const current = box();
		if (!current) throw new Error(`нет флажка «${what}»`);
		if (current.checked) {
			steps.push(`${what}: уже отмечено`);
			return;
		}
		current.click();
		if (!await waitFor(() => box()?.checked, timing.settleMs, timing.pollMs)) throw new Error(`флажок «${what}» не отметился`);
		steps.push(`${what}: отмечено`);
	}
	/** Runs the whole job; resolves when done and rejects with a readable Error. `steps` is appended as it goes. */
	async function fillSelected(doc, options, steps, timing = DEFAULT_TIMING) {
		const page = preflightPage(doc);
		if (!page.ok) throw new Error(`не та страница портала, не найдено: ${page.missing.join(", ")}`);
		if (options.files) await selectFiles(doc, options.files, steps, {
			settleMs: timing.settleMs,
			pollMs: timing.pollMs
		});
		if (!locatePortal(doc).tiles.some((tile) => tile.selected)) throw new Error("в портале не выбран ни один файл");
		const panel = preflightPanel(doc);
		if (!panel.ok) throw new Error(`нет элементов панели: ${panel.missing.join(", ")}`);
		await setCategory(doc, options.category, timing, steps);
		if (options.generativeAi) await tick(() => locatePortal(doc).generativeAi, "Created using generative AI", timing, steps);
		if (options.fictional) {
			if (!locatePortal(doc).generativeAi?.checked) throw new Error("«fictional» требует отмеченного generative AI");
			if (!await waitFor(() => locatePortal(doc).fictional, timing.fictionalMs, timing.pollMs)) throw new Error("флажок «People and Property are fictional» не появился");
			await tick(() => locatePortal(doc).fictional, "People and Property are fictional", timing, steps);
		}
		if (options.save) {
			const save = locatePortal(doc).saveWork;
			if (!save || save.disabled) steps.push("Save work недоступна, не нажата");
			else {
				save.click();
				steps.push("Save work нажата");
			}
		}
	}
	// src/portal/inject.ts
	function createPortal(doc) {
		let job = {
			status: "idle",
			steps: []
		};
		return {
			run(options) {
				if (job.status === "running") return;
				const current = {
					status: "running",
					steps: []
				};
				job = current;
				fillSelected(doc, options, current.steps).then(() => {
					current.status = "done";
				}, (reason) => {
					current.status = "error";
					current.error = reason instanceof Error ? reason.message : String(reason);
				});
			},
			state: () => JSON.stringify(job)
		};
	}
	/** Installs the job once: a re-evaluated script must not replace a job that is running. */
	function install(target, doc) {
		target.__stockPortal ?? (target.__stockPortal = createPortal(doc));
	}
	install(window, document);
	exports.createPortal = createPortal;
	exports.install = install;
	return exports;
})({});
