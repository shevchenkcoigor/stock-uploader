var StockPortalBundle = (function(exports) {
	Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
	// src/portal/locate.ts
	var SELECTORS = {
		tiles: "[data-t=\"assets-content-grid\"] [role=\"option\"]",
		thumbnail: "img[alt=\"thumbnail\"]",
		pagination: "[data-t=\"core-pagination\"]",
		paginationLinks: "[data-t=\"core-pagination\"] ul.the-paginator-list a",
		currentPage: "a.blue.bleu-de-france-text",
		label: "label",
		checkbox: "input[type=\"checkbox\"]",
		sidePanel: "[data-t=\"content-side-panel\"]",
		contentTypeSelect: "[data-t=\"content-side-panel\"] select[name=\"contentType\"]",
		categorySelect: "[data-t=\"content-tagger-category-wrapper\"] select[name=\"category\"]",
		categoryButton: "[data-t=\"content-tagger-category-wrapper\"] button[data-t=\"content-tagger-category-select\"]",
		generativeAi: "input#content-tagger-generative-ai-checkbox",
		fictional: "[data-t=\"content-tagger-generative-ai-property-release\"] input#content-tagger-generative-ai-property-release-checkbox",
		noReleases: "[data-t=\"content-tagger-releases-area\"] input[type=\"radio\"][data-t=\"has-release-no\"]",
		saveWork: "button[data-t=\"save-work\"]",
		fileIds: "[data-t=\"asset-sidebar-footer-file-ids\"]",
		submit: "button[data-t=\"submit-moderation-button\"]"
	};
	/**
	* Option texts of the File type select (English portal). Options are found by text, not by value: the values
	* (`1`, `2` in the fixture) were never checked against the real portal.
	*/
	var CONTENT_TYPE_TEXT = {
		photo: "Photos",
		illustration: "Illustrations"
	};
	var NEXT_PAGE_TEXT = "Next";
	var PREV_PAGE_TEXT = "Prev";
	var PAGE_NUMBER = /^\d+$/;
	var SELECT_ALL_TEXT = "Select All";
	/** Thumbnail file names look like `220_F_<file id>_<hash>.jpg`. */
	var THUMBNAIL_ID = /\/\d+_F_(\d+)_[^/?]+\.jpg(?:\?|$)/;
	var FILE_IDS_TEXT = /^File ID\(s\):\s*(\d+(?:\s*,\s*\d+)*)\s*-\s*Original name\(s\):\s*(.+)$/;
	var FOOTER_IDS_TEXT = /^File ID\(s\):\s*(\d+(?:\s*,\s*\d+)*)/;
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
	var CONTENT_TYPE_TEXTS = Object.values(CONTENT_TYPE_TEXT);
	/**
	* The File type dropdown button: its data-t was not captured from the real portal, so it is the button in the
	* side panel (outside the category wrapper) whose text is one of the two type names.
	*/
	function contentTypeButtonOf(doc) {
		const panel = doc.querySelector(SELECTORS.sidePanel);
		return Array.from(panel?.querySelectorAll("button") ?? []).find((button) => CONTENT_TYPE_TEXTS.includes(button.textContent?.trim() ?? "") && button.closest("[data-t=\"content-tagger-category-wrapper\"]") === null) ?? null;
	}
	function contentTypeOf(doc) {
		const button = contentTypeButtonOf(doc);
		if (button) {
			const currentLabel = () => button.textContent?.trim() ?? "";
			return {
				button,
				select: null,
				valueFor: () => null,
				currentLabel,
				matches: (type) => currentLabel() === CONTENT_TYPE_TEXT[type]
			};
		}
		const select = doc.querySelector(SELECTORS.contentTypeSelect);
		if (!select) return null;
		const valueFor = (type) => {
			const option = Array.from(select.options).find((item) => item.text.trim() === CONTENT_TYPE_TEXT[type]);
			return option ? option.value : null;
		};
		return {
			button: null,
			select,
			valueFor,
			currentLabel: () => select.selectedOptions[0]?.text.trim() ?? "",
			matches: (type) => {
				const value = valueFor(type);
				return value !== null && select.value === value;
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
	/**
	* File ids the side panel footer lists, whatever the names look like; null when the footer shows none.
	* Only the ids are read, so this works for several files without pairing them with names.
	*/
	function footerFileIds(doc) {
		const text = doc.querySelector(SELECTORS.fileIds)?.textContent?.trim() ?? "";
		const match = FOOTER_IDS_TEXT.exec(text);
		return match ? match[1].split(",").map((id) => id.trim()) : null;
	}
	/** Null when the page has no paginator at all: then the files are on a single page. */
	function locatePaginator(doc) {
		const links = Array.from(doc.querySelectorAll(SELECTORS.paginationLinks));
		if (links.length === 0) return null;
		const textOf = (link) => link.textContent?.trim() ?? "";
		const byText = (text) => links.find((link) => textOf(link) === text) ?? null;
		const currentText = links.find((link) => link.matches(SELECTORS.currentPage))?.textContent?.trim() ?? "";
		return {
			current: PAGE_NUMBER.test(currentText) ? Number(currentText) : null,
			next: byText(NEXT_PAGE_TEXT),
			prev: byText(PREV_PAGE_TEXT),
			pageLink: (page) => byText(String(page))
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
			contentType: contentTypeOf(doc),
			generativeAi,
			fictional: generativeAi?.checked ? doc.querySelector(SELECTORS.fictional) : null,
			noReleases: doc.querySelector(SELECTORS.noReleases),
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
			contentType: found.contentType !== null,
			category: found.category !== null,
			generativeAi: found.generativeAi !== null,
			fictional: !found.generativeAi?.checked || found.fictional !== null,
			saveWork: found.saveWork !== null,
			fileIds: found.fileIds !== null
		});
	}
	// src/portal/wait.ts
	var CANCELLED_TEXT = "отменено";
	function throwIfCancelled(cancel) {
		if (cancel?.cancelled) throw new Error(CANCELLED_TEXT);
	}
	var sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	/** The first truthy result of `find`, or null once the timeout has passed and a final look found nothing. */
	async function waitFor(find, timeoutMs, pollMs, cancel) {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			throwIfCancelled(cancel);
			const found = find();
			if (found) return found;
			if (Date.now() >= deadline) {
				await sleep(0);
				throwIfCancelled(cancel);
				return find() || null;
			}
			await sleep(pollMs);
		}
	}
	// src/portal/pages.ts
	/** Far above any real number of pages (3 digits fit the portal's own "go to page" box); stops a runaway loop. */
	var MAX_PAGE_STEPS = 1e3;
	var tilesKey = (doc) => locatePortal(doc).tiles.map((tile) => tile.fileId).join();
	var currentPage = (doc) => locatePaginator(doc)?.current ?? null;
	async function clickAndWait(doc, link, timing) {
		throwIfCancelled(timing.cancel);
		const before = tilesKey(doc);
		const pageBefore = currentPage(doc);
		link.click();
		let last = "";
		let since = Date.now();
		const settled = () => {
			const key = tilesKey(doc);
			const page = currentPage(doc);
			if (key === "" || key === before || pageBefore !== null && page === pageBefore) return false;
			const signature = `${page}|${key}`;
			if (signature !== last) {
				last = signature;
				since = Date.now();
			}
			return Date.now() - since >= timing.stableMs;
		};
		if (!await waitFor(settled, timing.pageMs, timing.pollMs, timing.cancel)) throw new Error("портал не показал другую страницу списка файлов");
	}
	/** Opens the next page; false on the last page or without a paginator. */
	async function goToNextPage(doc, timing) {
		const next = locatePaginator(doc)?.next;
		if (!next) return false;
		await clickAndWait(doc, next, timing);
		return true;
	}
	/** Opens page 1 (nothing to do without a paginator or on the first page). */
	async function goToFirstPage(doc, timing) {
		for (let step = 0; step < MAX_PAGE_STEPS; step++) {
			const paginator = locatePaginator(doc);
			if (!paginator || paginator.prev === null || paginator.current === 1) return;
			await clickAndWait(doc, paginator.pageLink(1) ?? paginator.prev, timing);
		}
		throw new Error("не удалось вернуться на первую страницу портала");
	}
	// src/portal/select.ts
	/**
	* Start of the error for wanted files that are not in the portal. The Rust side recognises it (a group waiting
	* for its files is tried again later), and so does `portalError.ts`: change all three together.
	*/
	var FILES_MISSING_TEXT = "в портале нет файлов";
	var selectedIds = (doc) => locatePortal(doc).tiles.filter((tile) => tile.selected).map((tile) => tile.fileId).sort();
	var waitUntil = async (test, timing) => await waitFor(() => test() || null, timing.settleMs, timing.pollMs, timing.cancel) !== null;
	var tileById = (doc, fileId) => locatePortal(doc).tiles.find((tile) => tile.fileId === fileId);
	async function click(doc, fileId, timing) {
		throwIfCancelled(timing.cancel);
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
	* Finds which of `names` are on the current portal page, selecting tiles one by one to read their names from
	* the footer (tiles show none). Names already in `cache` are not probed again; a cached id counts only while
	* its tile is on the page. Stops probing as soon as every name is found. Leaves some tile selected.
	*/
	async function findOnPage(doc, names, steps, timing, cache) {
		const tiles = locatePortal(doc).tiles;
		const idsByName = /* @__PURE__ */ new Map();
		const ambiguous = /* @__PURE__ */ new Set();
		const wantedNames = new Set(names);
		for (const tile of tiles) {
			throwIfCancelled(timing.cancel);
			if ([...wantedNames].every((name) => idsByName.has(name))) break;
			let name = cache.get(tile.fileId);
			if (name === void 0) {
				await isolate(doc, tile.fileId, tiles.length, timing);
				name = await nameOf(doc, tile.fileId, timing);
				cache.set(tile.fileId, name);
				steps.push(`проверен файл ${tile.fileId}: ${name}`);
			}
			if (!wantedNames.has(name)) continue;
			if (idsByName.has(name)) ambiguous.add(name);
			else idsByName.set(name, tile.fileId);
		}
		return {
			idsByName,
			ambiguous
		};
	}
	/** Selects exactly the tiles `ids` of the current page (see `applySelection`); never touches Submit or Delete. */
	async function selectIds(doc, ids, steps, timing, modifiers) {
		await applySelection(doc, ids, steps, timing, modifiers);
		steps.push(`выбрано файлов: ${ids.length}`);
	}
	var MODIFIER_ORDER = [
		"metaKey",
		"ctrlKey",
		"shiftKey"
	];
	var MODIFIER_NAMES = {
		metaKey: "Cmd",
		ctrlKey: "Ctrl",
		shiftKey: "Shift"
	};
	async function modifierClick(doc, fileId, modifier, timing) {
		throwIfCancelled(timing.cancel);
		const tile = tileById(doc, fileId);
		if (!tile) throw new Error(`плитка файла ${fileId} пропала со страницы портала`);
		const before = selectedIds(doc).join();
		tile.element.dispatchEvent(new MouseEvent("click", {
			bubbles: true,
			cancelable: true,
			[modifier]: true
		}));
		await waitUntil(() => selectedIds(doc).join() !== before, timing);
	}
	var sameSet = (a, b) => a.length === b.length && a.every((id) => b.includes(id));
	/**
	* Brings the selection to exactly `ids`. A plain click on the first wanted tile replaces the whole selection
	* in the real portal (dropping unwanted tiles); every other tile is added with a modifier click, whichever of
	* Cmd, Ctrl or Shift the page honours. Nothing loops: a click that gives an unexpected selection is an error.
	*/
	async function applySelection(doc, ids, steps, timing, memory) {
		if (sameSet(selectedIds(doc), ids)) return;
		const first = ids[0];
		const plainFirst = async () => {
			for (let attempt = 0; attempt < 2 && !selectedIds(doc).includes(first); attempt++) await click(doc, first, timing);
			if (!selectedIds(doc).includes(first)) throw new Error(`не удалось выбрать файл ${first}`);
		};
		if (!(selectedIds(doc).length === 1 && selectedIds(doc)[0] === first)) {
			if (selectedIds(doc).includes(first)) {
				await click(doc, first, timing);
				if (!selectedIds(doc).includes(first)) await plainFirst();
			} else await plainFirst();
			steps.push(`выбор файла ${first}: выбран обычным кликом`);
		}
		const toggled = (before, id) => before.includes(id) ? before.filter((item) => item !== id) : [...before, id];
		for (let round = 0; round <= doc.querySelectorAll("[role=\"option\"]").length; round++) {
			const next = locatePortal(doc).tiles.find((tile) => tile.selected !== ids.includes(tile.fileId));
			if (!next) {
				if (sameSet(selectedIds(doc), ids)) return;
				break;
			}
			const before = selectedIds(doc);
			const expected = toggled(before, next.fileId);
			const order = memory.working ? [memory.working] : MODIFIER_ORDER;
			let done = false;
			for (const modifier of order) {
				await modifierClick(doc, next.fileId, modifier, timing);
				if (sameSet(selectedIds(doc), expected)) {
					memory.working = modifier;
					steps.push(`выбор файла ${next.fileId}: ${ids.includes(next.fileId) ? "добавлен" : "снят"} (${MODIFIER_NAMES[modifier]}+клик)`);
					done = true;
					break;
				}
				if (!sameSet(selectedIds(doc), before)) {
					if (!(before.length === 1 && before[0] === first)) break;
					await plainFirst();
					if (!sameSet(selectedIds(doc), before)) break;
				}
			}
			if (!done) {
				const tried = order.map((modifier) => MODIFIER_NAMES[modifier]).join(", ");
				throw new Error(`не удалось изменить выбор файла ${next.fileId} (пробовал: ${tried})`);
			}
		}
		throw new Error("выбор файлов в портале не совпал с запрошенным");
	}
	// src/portal/fill.ts
	var DEFAULT_TIMING = {
		settleMs: 1500,
		fictionalMs: 5e3,
		pollMs: 50,
		stableMs: 600,
		panelMs: 1e4
	};
	var OPTION_LIST = "[role=\"listbox\"]:not([data-t=\"assets-content-grid\"]) [role=\"option\"]";
	function selectCategory(doc) {
		const category = locatePortal(doc).category;
		if (!category) throw new Error("нет выбора категории");
		return category;
	}
	function selectContentType(doc) {
		const control = locatePortal(doc).contentType;
		if (!control) throw new Error("нет выбора типа файла");
		return control;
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
	async function chooseByButton(doc, button, name, what, timing) {
		button.click();
		const option = await waitFor(() => Array.from(doc.querySelectorAll(OPTION_LIST)).find((item) => item.textContent?.trim() === name), timing.settleMs, timing.pollMs, timing.cancel);
		if (!option) throw new Error(`в списке ${what} нет «${name}»`);
		option.click();
	}
	async function setContentType(doc, type, timing, steps) {
		throwIfCancelled(timing.cancel);
		const control = selectContentType(doc);
		const wanted = CONTENT_TYPE_NAME[type];
		if (control.button) {
			if (!control.matches(type)) await chooseByButton(doc, control.button, wanted, "типов файла", timing);
		} else if (control.select) {
			const value = control.valueFor(type);
			if (value === null) throw new Error(`типа файла «${wanted}» нет в списке портала`);
			if (control.select.value !== value) setSelectValue(control.select, value);
		}
		const taken = () => locatePortal(doc).contentType?.matches(type) === true;
		if (!await waitFor(taken, timing.settleMs, timing.pollMs, timing.cancel)) throw new Error(`тип файла не установился: в портале «${locatePortal(doc).contentType?.currentLabel() ?? "нет выбора"}»`);
		steps.push(`тип файла: ${control.currentLabel()}`);
	}
	async function setCategory(doc, name, timing, steps) {
		throwIfCancelled(timing.cancel);
		const value = await waitFor(() => locatePortal(doc).category?.valueFor(name), timing.settleMs, timing.pollMs, timing.cancel);
		if (value === null) throw new Error(`категории «${name}» нет в списке портала`);
		const control = selectCategory(doc);
		const taken = () => {
			const now = locatePortal(doc).category;
			return now !== null && categoryTaken(now, name, value);
		};
		setSelectValue(control.select, value);
		if (!await waitFor(taken, timing.settleMs, timing.pollMs, timing.cancel)) {
			steps.push("select не принял значение, выбираю через список");
			await chooseByButton(doc, selectCategory(doc).button, name, "категорий", timing);
			if (!await waitFor(taken, timing.settleMs, timing.pollMs, timing.cancel)) {
				const now = selectCategory(doc);
				throw new Error(`категория не установилась: select=${now.select.value}, кнопка «${label(now)}»`);
			}
		}
		steps.push(`категория: ${name}`);
	}
	async function setChecked(box, wanted, what, timing, steps) {
		throwIfCancelled(timing.cancel);
		const current = box();
		if (!current) throw new Error(`нет флажка «${what}»`);
		if (current.checked === wanted) {
			steps.push(`${what}: ${wanted ? "уже отмечено" : "уже снято"}`);
			return;
		}
		current.click();
		if (!await waitFor(() => box()?.checked === wanted, timing.settleMs, timing.pollMs, timing.cancel)) throw new Error(`флажок «${what}» не ${wanted ? "отметился" : "снялся"}`);
		steps.push(`${what}: ${wanted ? "отмечено" : "снято"}`);
	}
	function panelState(doc) {
		const found = locatePortal(doc);
		return {
			contentTypeLabel: found.contentType?.currentLabel() ?? "",
			categoryValue: found.category?.select.value ?? "",
			categoryLabel: found.category ? label(found.category) : "",
			ai: found.generativeAi?.checked ?? null,
			fictional: found.fictional?.checked ?? null,
			noReleases: found.noReleases?.checked ?? null,
			saveDisabled: found.saveWork?.disabled ?? null,
			ids: [...footerFileIds(doc) ?? []].sort().join(",")
		};
	}
	/**
	* Waits until the footer lists exactly the wanted files and the panel's values stop changing: right after a
	* selection the portal may still re-fill the panel from the server, which would overwrite what we set.
	*/
	async function waitSettled(doc, wantedIds, timing) {
		const wanted = wantedIds === null ? null : [...wantedIds].sort().join(",");
		const deadline = Date.now() + timing.panelMs;
		let last = "";
		let since = Date.now();
		let confirmed = false;
		let graced = false;
		for (;;) {
			throwIfCancelled(timing.cancel);
			const state = panelState(doc);
			const now = JSON.stringify(state);
			if (now !== last) {
				last = now;
				since = Date.now();
			}
			const idsMatch = wanted === null || state.ids === wanted;
			const stable = idsMatch && Date.now() - since >= timing.stableMs;
			if (stable && confirmed) return;
			if (stable) {
				confirmed = true;
				await sleep(0);
				continue;
			}
			confirmed = false;
			if (Date.now() >= deadline && !graced) {
				graced = true;
				await sleep(0);
				continue;
			}
			if (Date.now() >= deadline) throw new Error(idsMatch ? "панель портала не успокоилась: значения продолжают меняться" : `панель портала показывает другие файлы: «${state.ids}», ожидались «${wanted}»`);
			await sleep(timing.pollMs);
		}
	}
	var CONTENT_TYPE_NAME = {
		photo: "Photos",
		illustration: "Illustrations"
	};
	function describeState(type, category, ai, fictional, noReleases) {
		return `тип файла «${type}», категория «${category}», AI ${ai ? "да" : "нет"}, fictional ${fictional ? "да" : "нет"}${noReleases === null ? "" : `, releases «No» ${noReleases ? "да" : "нет"}`}`;
	}
	/** Null when the panel shows what was requested; otherwise "expected vs actual" for the error. */
	function mismatch(doc, options, categoryValue) {
		const state = panelState(doc);
		const fictional = options.generativeAi && options.fictional;
		const typeText = CONTENT_TYPE_NAME[options.contentType];
		if (locatePortal(doc).contentType?.matches(options.contentType) === true && state.categoryValue === categoryValue && state.categoryLabel === options.category && (state.ai ?? false) === options.generativeAi && (state.fictional ?? false) === fictional && state.noReleases !== false) return null;
		return `ожидалось: ${describeState(typeText, options.category, options.generativeAi, fictional, state.noReleases === null ? null : true)}; в портале: ${describeState(state.contentTypeLabel, state.categoryLabel, state.ai ?? false, state.fictional ?? false, state.noReleases)}`;
	}
	async function apply(doc, options, timing, steps) {
		await setContentType(doc, options.contentType, timing, steps);
		await setCategory(doc, options.category, timing, steps);
		await setChecked(() => locatePortal(doc).generativeAi, options.generativeAi, "Created using generative AI", timing, steps);
		if (options.generativeAi && options.fictional) {
			if (!await waitFor(() => locatePortal(doc).fictional, timing.fictionalMs, timing.pollMs, timing.cancel)) throw new Error("флажок «People and Property are fictional» не появился");
			await setChecked(() => locatePortal(doc).fictional, true, "People and Property are fictional", timing, steps);
		} else if (locatePortal(doc).fictional?.checked) await setChecked(() => locatePortal(doc).fictional, false, "People and Property are fictional", timing, steps);
		if (locatePortal(doc).noReleases) await setChecked(() => locatePortal(doc).noReleases, true, "Recognizable people or property: No", timing, steps);
	}
	/** Reads the panel back after it settles and compares it with the request; the caller decides what to do. */
	async function readBack(doc, options, ids, timing) {
		await waitSettled(doc, ids, timing);
		const value = selectCategory(doc).valueFor(options.category);
		return value === null ? `категории «${options.category}» нет в списке портала` : mismatch(doc, options, value);
	}
	/**
	* After Save work the portal may change the selection itself (for instance keep only the first file), so the
	* footer need not list all wanted files. Values are compared only while it shows a non-empty subset of them.
	*/
	async function recheckAfterSave(doc, options, ids, timing, steps) {
		await waitSettled(doc, null, timing);
		const shown = footerFileIds(doc) ?? [];
		if (shown.length === 0 || !shown.every((id) => ids.includes(id))) {
			steps.push("после Save work выбор изменился, значения не перепроверены");
			return;
		}
		const value = selectCategory(doc).valueFor(options.category);
		const wrong = value === null ? `категории «${options.category}» нет в списке портала` : mismatch(doc, options, value);
		if (wrong !== null) throw new Error(`после Save work портал показывает другое. ${wrong}`);
		if (shown.length < ids.length) steps.push("после Save work в панели осталась часть файлов, значения проверены");
	}
	/** Fills the panel for the files `ids` selected on the current page; with `options.save` also saves them. */
	async function fillIds(doc, options, ids, steps, timing) {
		if (ids.length === 0) throw new Error("в портале не выбран ни один файл");
		await waitSettled(doc, ids, timing);
		const panel = preflightPanel(doc);
		if (!panel.ok) throw new Error(`нет элементов панели: ${panel.missing.join(", ")}`);
		await apply(doc, options, timing, steps);
		let wrong = await readBack(doc, options, ids, timing);
		if (wrong !== null) {
			steps.push(`проверка не прошла (${wrong}), заполняю ещё раз`);
			await waitSettled(doc, ids, timing);
			await apply(doc, options, timing, steps);
			wrong = await readBack(doc, options, ids, timing);
			if (wrong !== null) throw new Error(`портал не принял значения. ${wrong}`);
		}
		steps.push("значения проверены после заполнения");
		if (options.save) {
			throwIfCancelled(timing.cancel);
			const save = locatePortal(doc).saveWork;
			if (!save || save.disabled) {
				steps.push("Save work недоступна, не нажата");
				return;
			}
			throwIfCancelled(timing.cancel);
			save.click();
			const finished = () => {
				const button = locatePortal(doc).saveWork;
				return !button || button.disabled ? true : null;
			};
			if (!await waitFor(finished, timing.panelMs, timing.pollMs, timing.cancel)) throw new Error("Save work не завершилась: кнопка осталась активной");
			steps.push("Save work нажата, сохранено");
			await recheckAfterSave(doc, options, ids, timing, steps);
		}
	}
	/**
	* Fills the named files wherever they are in the paginated list. The search starts on page 1 and goes on with
	* `Next` until every file is found or the last page is done. A selection may not survive a page change, so the
	* files of each page are selected, filled and saved before the next page is opened. Ends on the last page visited.
	*/
	async function fillAcrossPages(doc, options, steps, timing, cache, modifiers, skipped) {
		const selectTiming = {
			settleMs: timing.settleMs,
			pollMs: timing.pollMs,
			cancel: timing.cancel
		};
		const pageTiming = {
			pageMs: timing.panelMs,
			pollMs: timing.pollMs,
			stableMs: timing.stableMs,
			cancel: timing.cancel
		};
		const paged = locatePaginator(doc) !== null;
		let remaining = [...options.files];
		let filled = 0;
		let pages = 0;
		await goToFirstPage(doc, pageTiming);
		for (;;) {
			pages++;
			const { idsByName, ambiguous } = await findOnPage(doc, remaining, steps, selectTiming, cache);
			if (ambiguous.size > 0) throw new Error(`на странице портала несколько файлов с именем: ${[...ambiguous].join(", ")}`);
			if (idsByName.size > 0) {
				const ids = [...new Set(idsByName.values())];
				if (paged) steps.push(`страница портала ${pages}: найдено файлов ${idsByName.size}`);
				await selectIds(doc, ids, steps, selectTiming, modifiers);
				await fillIds(doc, options, ids, steps, timing);
				filled += idsByName.size;
				remaining = remaining.filter((name) => !idsByName.has(name));
			}
			if (remaining.length === 0 || !await goToNextPage(doc, pageTiming)) break;
		}
		if (remaining.length === 0) return;
		if (!options.skipMissing || filled === 0) {
			const where = paged ? `просмотрено страниц: ${pages}` : "ищу только на текущей странице";
			throw new Error(`${FILES_MISSING_TEXT} (${where}): ${remaining.join(", ")}`);
		}
		skipped.push(...remaining);
		steps.push(`пропущено ${skipped.length}: нет в портале`);
	}
	/**
	* Runs the whole job; resolves when done and rejects with a readable Error. `steps` is appended as it goes.
	* `skipped` receives the names left out when `skipMissing` is set.
	* `cache` keeps the names learned while selecting files, so a later group does not probe again.
	*/
	async function fillSelected(doc, options, steps, timing = DEFAULT_TIMING, cache = /* @__PURE__ */ new Map(), modifiers = {}, skipped = []) {
		throwIfCancelled(timing.cancel);
		const page = preflightPage(doc);
		if (!page.ok) throw new Error(`не та страница портала, не найдено: ${page.missing.join(", ")}`);
		const files = options.files;
		if (files) {
			await fillAcrossPages(doc, {
				...options,
				files
			}, steps, timing, cache, modifiers, skipped);
			return;
		}
		await fillIds(doc, options, locatePortal(doc).tiles.filter((tile) => tile.selected).map((tile) => tile.fileId), steps, timing);
	}
	// src/portal/inject.ts
	/** Raise when the contract with Rust changes: a page holding an older object gets it replaced. */
	var PORTAL_VERSION = 5;
	var idleJob = () => ({
		jobId: "",
		status: "idle",
		steps: [],
		skipped: []
	});
	function createPortal(doc) {
		let job = idleJob();
		let cancel = { cancelled: false };
		let ended = Promise.resolve();
		const names = /* @__PURE__ */ new Map();
		const modifiers = {};
		return {
			version: 5,
			run(options) {
				cancel.cancelled = true;
				const flag = { cancelled: false };
				cancel = flag;
				const current = {
					jobId: options.jobId,
					status: "running",
					steps: [],
					skipped: []
				};
				job = current;
				const previous = ended;
				ended = (async () => {
					await previous;
					try {
						throwIfCancelled(flag);
						await fillSelected(doc, options, current.steps, {
							...DEFAULT_TIMING,
							cancel: flag
						}, names, modifiers, current.skipped);
						current.status = "done";
					} catch (reason) {
						current.status = "error";
						current.error = reason instanceof Error ? reason.message : String(reason);
					}
				})();
			},
			state: () => JSON.stringify(job),
			cancel() {
				if (job.status === "running") cancel.cancelled = true;
			}
		};
	}
	function isRunning(portal) {
		try {
			return JSON.parse(portal.state()).status === "running";
		} catch {
			return false;
		}
	}
	/**
	* Installs the portal object. A re-evaluated script keeps a running job of the same version, but replaces
	* an older or unversioned object (it would not understand jobId or cancel) as soon as that is not running.
	*/
	function install(target, doc) {
		const existing = target.__stockPortal;
		if (existing && existing.version === 5) return;
		if (existing && isRunning(existing)) return;
		target.__stockPortal = createPortal(doc);
	}
	install(window, document);
	exports.PORTAL_VERSION = PORTAL_VERSION;
	exports.createPortal = createPortal;
	exports.install = install;
	return exports;
})({});
