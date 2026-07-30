(function () {
  "use strict";

  var AUDIO_EXTENSIONS = new Set(["flac", "wav", "wave", "aiff", "aif", "mp3", "aac", "m4a", "mp4", "ogg", "oga", "opus", "webm", "wma"]);
  var state = {
    tracks: [],
    selectedId: null,
    queueRunning: false,
    nextId: 1,
    worker: null,
    pendingJobs: new Map(),
    renderCache: null,
    dragDepth: 0
  };

  var elements = {
    fileInput: byId("fileInput"),
    folderInput: byId("folderInput"),
    addFilesButton: byId("addFilesButton"),
    addFolderButton: byId("addFolderButton"),
    emptyAddButton: byId("emptyAddButton"),
    welcomeAddButton: byId("welcomeAddButton"),
    clearButton: byId("clearButton"),
    searchInput: byId("searchInput"),
    sortSelect: byId("sortSelect"),
    verdictFilter: byId("verdictFilter"),
    trackList: byId("trackList"),
    libraryEmpty: byId("libraryEmpty"),
    trackCount: byId("trackCount"),
    suspiciousCount: byId("suspiciousCount"),
    exportButton: byId("exportButton"),
    welcomeView: byId("welcomeView"),
    detailView: byId("detailView"),
    detailTitle: byId("detailTitle"),
    metadataLine: byId("metadataLine"),
    verdictBadge: byId("verdictBadge"),
    verdictText: byId("verdictText"),
    verdictScore: byId("verdictScore"),
    frequencySelect: byId("frequencySelect"),
    rangeSelect: byId("rangeSelect"),
    paletteSelect: byId("paletteSelect"),
    viewRangeLabel: byId("viewRangeLabel"),
    spectrogramStage: byId("spectrogramStage"),
    spectrogramCanvas: byId("spectrogramCanvas"),
    canvasEmpty: byId("canvasEmpty"),
    canvasMessage: byId("canvasMessage"),
    hoverReadout: byId("hoverReadout"),
    playButton: byId("playButton"),
    currentTime: byId("currentTime"),
    durationTime: byId("durationTime"),
    seekInput: byId("seekInput"),
    volumeInput: byId("volumeInput"),
    audioPlayer: byId("audioPlayer"),
    cutoffMetric: byId("cutoffMetric"),
    cutoffSub: byId("cutoffSub"),
    dropMetric: byId("dropMetric"),
    dropSub: byId("dropSub"),
    extensionMetric: byId("extensionMetric"),
    extensionSub: byId("extensionSub"),
    confidenceMetric: byId("confidenceMetric"),
    confidenceSub: byId("confidenceSub"),
    analysisSummary: byId("analysisSummary"),
    evidenceList: byId("evidenceList"),
    reanalyzeButton: byId("reanalyzeButton"),
    dropOverlay: byId("dropOverlay"),
    toastStack: byId("toastStack")
  };

  initializeWorker();
  bindEvents();
  renderAll();

  function byId(id) {
    return document.getElementById(id);
  }

  function initializeWorker() {
    if (state.worker) state.worker.terminate();
    state.pendingJobs.forEach(function (job) { job.reject(new Error("分析已取消")); });
    state.pendingJobs.clear();
    var blob = new Blob([window.LOSSLESS_SCOPE_WORKER], { type: "text/javascript" });
    state.worker = new Worker(URL.createObjectURL(blob));
    state.worker.addEventListener("message", handleWorkerMessage);
    state.worker.addEventListener("error", function (event) {
      showToast("分析线程错误：" + event.message, true);
    });
  }

  function handleWorkerMessage(event) {
    var message = event.data || {};
    var job = state.pendingJobs.get(message.id);
    if (!job) return;
    if (message.type === "progress") {
      job.onProgress(message.progress || 0);
      return;
    }
    state.pendingJobs.delete(message.id);
    if (message.type === "complete") job.resolve(message.result);
    else job.reject(new Error(message.message || "频谱分析失败"));
  }

  function runWorker(track, windows, columns, fftSize, sampleRate, codecKey, onProgress) {
    return new Promise(function (resolve, reject) {
      state.pendingJobs.set(track.id, { resolve: resolve, reject: reject, onProgress: onProgress });
      state.worker.postMessage({
        type: "analyze",
        id: track.id,
        windows: windows.buffer,
        columns: columns,
        fftSize: fftSize,
        sampleRate: sampleRate,
        extension: codecKey
      }, [windows.buffer]);
    });
  }

  function bindEvents() {
    elements.addFilesButton.addEventListener("click", function () { elements.fileInput.click(); });
    elements.emptyAddButton.addEventListener("click", function () { elements.fileInput.click(); });
    elements.welcomeAddButton.addEventListener("click", function () { elements.fileInput.click(); });
    elements.addFolderButton.addEventListener("click", function () { elements.folderInput.click(); });
    elements.fileInput.addEventListener("change", function () { addFiles(elements.fileInput.files); elements.fileInput.value = ""; });
    elements.folderInput.addEventListener("change", function () { addFiles(elements.folderInput.files); elements.folderInput.value = ""; });
    elements.clearButton.addEventListener("click", clearAll);
    elements.searchInput.addEventListener("input", renderTrackList);
    elements.sortSelect.addEventListener("change", renderTrackList);
    elements.verdictFilter.addEventListener("change", renderTrackList);
    elements.trackList.addEventListener("click", function (event) {
      var row = event.target.closest("[data-track-id]");
      if (row) selectTrack(row.getAttribute("data-track-id"));
    });
    elements.frequencySelect.addEventListener("change", invalidateAndRenderSpectrum);
    elements.rangeSelect.addEventListener("change", invalidateAndRenderSpectrum);
    elements.paletteSelect.addEventListener("change", invalidateAndRenderSpectrum);
    elements.reanalyzeButton.addEventListener("click", reanalyzeSelected);
    elements.exportButton.addEventListener("click", exportReport);

    elements.playButton.addEventListener("click", togglePlayback);
    elements.volumeInput.addEventListener("input", function () { elements.audioPlayer.volume = Number(elements.volumeInput.value); });
    elements.seekInput.addEventListener("input", function () {
      var duration = elements.audioPlayer.duration;
      if (isFinite(duration) && duration > 0) elements.audioPlayer.currentTime = (Number(elements.seekInput.value) / 1000) * duration;
    });
    elements.audioPlayer.addEventListener("timeupdate", updateTransport);
    elements.audioPlayer.addEventListener("durationchange", updateTransport);
    elements.audioPlayer.addEventListener("play", function () { elements.playButton.textContent = "Ⅱ"; elements.playButton.setAttribute("aria-label", "暂停"); });
    elements.audioPlayer.addEventListener("pause", function () { elements.playButton.textContent = "▶"; elements.playButton.setAttribute("aria-label", "播放"); renderSpectrum(); });
    elements.audioPlayer.addEventListener("ended", function () { elements.playButton.textContent = "▶"; updateTransport(); });
    elements.audioPlayer.addEventListener("error", function () { showToast("浏览器无法播放这个文件，但仍可尝试频谱分析。", true); });

    elements.spectrogramCanvas.addEventListener("mousemove", handleCanvasHover);
    elements.spectrogramCanvas.addEventListener("mouseleave", function () { elements.hoverReadout.classList.add("hidden"); });
    elements.spectrogramCanvas.addEventListener("click", seekFromCanvas);

    window.addEventListener("dragenter", handleDragEnter);
    window.addEventListener("dragover", function (event) { event.preventDefault(); });
    window.addEventListener("dragleave", handleDragLeave);
    window.addEventListener("drop", handleDrop);
    window.addEventListener("resize", debounce(function () { renderSpectrum(); }, 80));
  }

  function addFiles(fileList) {
    var incoming = Array.from(fileList || []).filter(isAudioFile);
    if (!incoming.length) {
      showToast("没有找到浏览器可识别的音频文件。", true);
      return;
    }

    var existingKeys = new Set(state.tracks.map(fileKey));
    var added = [];
    incoming.sort(function (a, b) { return (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name, "zh-CN", { numeric: true }); });
    incoming.forEach(function (file) {
      var key = [file.name, file.size, file.lastModified, file.webkitRelativePath || ""].join("|");
      if (existingKeys.has(key)) return;
      existingKeys.add(key);
      var extension = getExtension(file.name);
      var track = {
        id: "track-" + state.nextId++,
        file: file,
        url: URL.createObjectURL(file),
        extension: extension,
        status: "queued",
        progress: 0,
        error: "",
        metadata: { format: extension ? extension.toUpperCase() : "音频", codecKey: extension },
        result: null,
        analysisVersion: 0
      };
      state.tracks.push(track);
      added.push(track);
    });

    if (!added.length) {
      showToast("这些文件已在列表中。", false);
      return;
    }
    if (!state.selectedId) state.selectedId = added[0].id;
    renderAll();
    processQueue();
  }

  function isAudioFile(file) {
    var extension = getExtension(file.name);
    return AUDIO_EXTENSIONS.has(extension) || (file.type && file.type.indexOf("audio/") === 0);
  }

  function fileKey(track) {
    var file = track.file;
    return [file.name, file.size, file.lastModified, file.webkitRelativePath || ""].join("|");
  }

  async function processQueue() {
    if (state.queueRunning) return;
    state.queueRunning = true;
    try {
      while (true) {
        var track = state.tracks.find(function (item) { return item.status === "queued"; });
        if (!track) break;
        try {
          await analyzeTrack(track);
        } catch (error) {
          if (state.tracks.indexOf(track) >= 0) {
            track.status = "error";
            track.progress = 0;
            track.error = friendlyError(error);
            renderAll();
          }
        }
      }
    } finally {
      state.queueRunning = false;
    }
  }

  async function analyzeTrack(track) {
    track.status = "decoding";
    track.progress = 0.02;
    track.error = "";
    track.result = null;
    renderAll();

    var arrayBuffer = await track.file.arrayBuffer();
    track.metadata = inspectContainer(arrayBuffer, track.file.name, track.file.size);
    track.progress = 0.06;
    renderAll();

    var audioBuffer = await decodeAudio(arrayBuffer, track.metadata.sampleRate);
    track.metadata.sampleRate = track.metadata.sampleRate || audioBuffer.sampleRate;
    track.metadata.analysisSampleRate = audioBuffer.sampleRate;
    track.metadata.channels = track.metadata.channels || audioBuffer.numberOfChannels;
    track.metadata.duration = audioBuffer.duration;
    track.status = "sampling";
    track.progress = 0.1;
    renderAll();

    var fftSize = audioBuffer.sampleRate >= 64000 ? 8192 : 4096;
    var columns = Math.max(420, Math.min(680, Math.round(window.innerWidth * 0.56)));
    var windows = await extractWindows(audioBuffer, columns, fftSize, function (progress) {
      track.progress = 0.1 + progress * 0.18;
      renderAll();
    });

    track.status = "analyzing";
    track.progress = 0.29;
    renderAll();
    var codecKey = track.metadata.codecKey || track.extension;
    var result = await runWorker(track, windows, columns, fftSize, audioBuffer.sampleRate, codecKey, function (progress) {
      track.progress = 0.29 + progress * 0.7;
      renderAll();
    });

    track.result = result;
    track.status = "done";
    track.progress = 1;
    track.analysisVersion += 1;
    state.renderCache = null;
    renderAll();
  }

  async function decodeAudio(arrayBuffer, sourceSampleRate) {
    var targetRate = Number(sourceSampleRate);
    if (!isFinite(targetRate) || targetRate < 8000 || targetRate > 384000) targetRate = 48000;
    var decodeCopy = arrayBuffer.slice(0);
    try {
      var offline = new OfflineAudioContext(1, 1, targetRate);
      return await offline.decodeAudioData(decodeCopy);
    } catch (offlineError) {
      var AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) throw offlineError;
      var context = new AudioContextClass({ sampleRate: targetRate });
      try {
        return await context.decodeAudioData(arrayBuffer.slice(0));
      } finally {
        if (context.close) context.close();
      }
    }
  }

  async function extractWindows(audioBuffer, columns, fftSize, onProgress) {
    var channels = [];
    for (var channel = 0; channel < audioBuffer.numberOfChannels; channel += 1) channels.push(audioBuffer.getChannelData(channel));
    var output = new Float32Array(columns * fftSize);
    var usableLength = Math.max(0, audioBuffer.length - fftSize);
    var channelDivisor = Math.max(1, channels.length);

    for (var column = 0; column < columns; column += 1) {
      var ratio = columns <= 1 ? 0 : column / (columns - 1);
      var start = Math.round(ratio * usableLength);
      var targetOffset = column * fftSize;
      for (var n = 0; n < fftSize; n += 1) {
        var sourceIndex = start + n;
        var mixed = 0;
        if (sourceIndex < audioBuffer.length) {
          for (var c = 0; c < channels.length; c += 1) mixed += channels[c][sourceIndex];
        }
        output[targetOffset + n] = mixed / channelDivisor;
      }
      if (column % 16 === 0 || column === columns - 1) {
        onProgress((column + 1) / columns);
        await nextFrame();
      }
    }
    return output;
  }

  function nextFrame() {
    return new Promise(function (resolve) { requestAnimationFrame(resolve); });
  }

  function selectTrack(id) {
    if (state.selectedId === id) return;
    state.selectedId = id;
    state.renderCache = null;
    elements.audioPlayer.pause();
    renderAll();
  }

  function getSelectedTrack() {
    return state.tracks.find(function (track) { return track.id === state.selectedId; }) || null;
  }

  function reanalyzeSelected() {
    var track = getSelectedTrack();
    if (!track || ["decoding", "sampling", "analyzing"].indexOf(track.status) >= 0) return;
    track.status = "queued";
    track.progress = 0;
    track.result = null;
    track.error = "";
    state.renderCache = null;
    renderAll();
    processQueue();
  }

  function clearAll() {
    if (!state.tracks.length) return;
    elements.audioPlayer.pause();
    elements.audioPlayer.removeAttribute("src");
    elements.audioPlayer.load();
    state.tracks.forEach(function (track) { URL.revokeObjectURL(track.url); });
    state.tracks = [];
    state.selectedId = null;
    state.queueRunning = false;
    state.renderCache = null;
    initializeWorker();
    renderAll();
  }

  function renderAll() {
    renderTrackList();
    renderSelected();
    var completed = state.tracks.filter(function (track) { return track.status === "done"; }).length;
    elements.exportButton.disabled = completed === 0;
  }

  function renderTrackList() {
    var query = elements.searchInput.value.trim().toLocaleLowerCase("zh-CN");
    var verdictFilter = elements.verdictFilter.value;
    var visible = state.tracks.filter(function (track) {
      if (query && (track.file.webkitRelativePath || track.file.name).toLocaleLowerCase("zh-CN").indexOf(query) < 0) return false;
      if (verdictFilter === "pending") return track.status !== "done" || !track.result;
      if (verdictFilter !== "all") return track.result && track.result.verdict.key === verdictFilter;
      return true;
    });

    var sortMode = elements.sortSelect.value;
    if (sortMode !== "added") {
      visible.sort(function (a, b) {
        var aConfidence = a.result && isFinite(Number(a.result.confidence)) ? Number(a.result.confidence) : -1;
        var bConfidence = b.result && isFinite(Number(b.result.confidence)) ? Number(b.result.confidence) : -1;
        var delta = aConfidence - bConfidence;
        return sortMode === "confidence-asc" ? delta : -delta;
      });
    }

    elements.trackCount.textContent = String(state.tracks.length);
    elements.suspiciousCount.textContent = String(state.tracks.filter(function (track) {
      return track.result && ["transcode", "upsampled", "review"].indexOf(track.result.verdict.key) >= 0;
    }).length);
    var noMatches = state.tracks.length > 0 && visible.length === 0;
    var emptyTitle = elements.libraryEmpty.querySelector("strong");
    var emptyAction = elements.libraryEmpty.querySelector("button");
    if (emptyTitle) emptyTitle.textContent = noMatches ? "没有符合条件的文件" : "尚未载入音频";
    if (emptyAction) emptyAction.classList.toggle("hidden", noMatches);
    elements.libraryEmpty.classList.toggle("hidden", state.tracks.length > 0 && !noMatches);
    elements.trackList.classList.toggle("hidden", state.tracks.length === 0 || noMatches);

    elements.trackList.innerHTML = visible.map(function (track) {
      var index = visible.indexOf(track) + 1;
      var status = rowStatus(track);
      var metadata = trackMetadataShort(track);
      var progress = Math.round(track.progress * 100);
      return '<button class="track-row ' + (track.id === state.selectedId ? "selected" : "") + '" type="button" data-track-id="' + track.id + '">' +
        '<span class="track-index">' + String(index).padStart(2, "0") + '</span>' +
        '<span class="track-copy"><span class="track-name">' + escapeHtml(track.file.name) + '</span><span class="track-meta">' + escapeHtml(metadata) + '</span></span>' +
        '<span class="row-status"><span class="status-pill ' + status.tone + '">' + escapeHtml(status.label) + '</span>' +
        (isProcessing(track) ? '<span class="mini-progress"><i style="--progress:' + progress + '%"></i></span>' : '<span class="row-score">' + escapeHtml(status.confidence || status.score) + '</span>') + '</span>' +
        '</button>';
    }).join("");
  }

  function rowStatus(track) {
    if (track.status === "error") return { label: "读取失败", tone: "bad", score: "—", confidence: "—" };
    if (track.status === "queued") return { label: "等待", tone: "", score: "—", confidence: "—" };
    if (track.status === "decoding") return { label: "解码", tone: "info", score: "", confidence: "" };
    if (track.status === "sampling") return { label: "抽样", tone: "info", score: "", confidence: "" };
    if (track.status === "analyzing") return { label: "分析", tone: "info", score: "", confidence: "" };
    if (!track.result) return { label: "等待", tone: "", score: "—", confidence: "—" };
    var verdict = track.result.verdict;
    return { label: verdict.label, tone: verdict.tone, score: verdict.score + "/100", confidence: "置信度 " + track.result.confidence + "%" };
  }

  function trackMetadataShort(track) {
    var metadata = track.metadata || {};
    var parts = [metadata.format || track.extension.toUpperCase()];
    if (metadata.sampleRate) parts.push(formatSampleRate(metadata.sampleRate));
    if (metadata.bitsPerSample) parts.push(metadata.bitsPerSample + " bit");
    if (metadata.duration) parts.push(formatTime(metadata.duration));
    else parts.push(formatBytes(track.file.size));
    return parts.join(" · ");
  }

  function renderSelected() {
    var track = getSelectedTrack();
    elements.welcomeView.classList.toggle("hidden", Boolean(track));
    elements.detailView.classList.toggle("hidden", !track);
    if (!track) return;

    elements.detailTitle.textContent = track.file.webkitRelativePath || track.file.name;
    elements.metadataLine.innerHTML = fullMetadata(track).map(function (item) { return "<span>" + escapeHtml(item) + "</span>"; }).join("");
    setPlayerTrack(track);
    elements.reanalyzeButton.disabled = isProcessing(track);

    if (track.status !== "done" || !track.result) {
      renderPendingDetail(track);
      return;
    }

    var result = track.result;
    var metrics = result.metrics;
    setVerdict(result.verdict.label, result.verdict.tone, result.verdict.score + "/100");
    elements.canvasEmpty.classList.add("hidden");
    elements.cutoffMetric.textContent = metrics.cutoffHz > 0 ? formatFrequency(metrics.cutoffHz) : "未检出";
    elements.cutoffSub.textContent = metrics.cutoffHz > 0 ? "候选边界" : "无稳定边界";
    elements.dropMetric.textContent = formatSignedDb(metrics.dropDb);
    elements.dropSub.textContent = "持续率 " + Math.round(metrics.persistence * 100) + "%";
    elements.extensionMetric.textContent = formatFrequency(metrics.extensionHz);
    elements.extensionSub.textContent = "奈奎斯特频率的 " + Math.round((metrics.extensionHz / metrics.nyquist) * 100) + "%";
    elements.confidenceMetric.textContent = result.confidence + "%";
    elements.confidenceSub.textContent = "风险分 " + result.verdict.score + "/100";
    elements.analysisSummary.textContent = result.summary;
    renderEvidence(result.evidence);
    renderSpectrum();
  }

  function renderPendingDetail(track) {
    var labels = {
      queued: "等待分析",
      decoding: "正在解码",
      sampling: "正在抽样",
      analyzing: "正在计算频谱",
      error: "分析失败"
    };
    var label = labels[track.status] || "等待分析";
    setVerdict(label, track.status === "error" ? "bad" : "neutral", isProcessing(track) ? Math.round(track.progress * 100) + "%" : "—");
    elements.canvasEmpty.classList.remove("hidden");
    elements.canvasMessage.textContent = track.status === "error" ? track.error : label + (isProcessing(track) ? " " + Math.round(track.progress * 100) + "%" : "");
    var spinner = elements.canvasEmpty.querySelector(".spinner");
    spinner.classList.toggle("hidden", track.status === "error" || track.status === "queued");
    setMetricPlaceholders(track.status === "error" ? "读取失败" : "等待分析");
    elements.analysisSummary.textContent = track.status === "error" ? track.error : "分析完成后显示主要证据";
    renderEvidence(track.status === "error" ? [{ tone: "bad", title: "无法分析此文件", detail: track.error }] : []);
    clearSpectrumCanvas();
  }

  function setMetricPlaceholders(text) {
    [elements.cutoffMetric, elements.dropMetric, elements.extensionMetric, elements.confidenceMetric].forEach(function (element) { element.textContent = "—"; });
    elements.cutoffSub.textContent = text;
    elements.dropSub.textContent = text;
    elements.extensionSub.textContent = text;
    elements.confidenceSub.textContent = "多特征综合";
  }

  function setVerdict(label, tone, score) {
    elements.verdictBadge.className = "verdict-badge " + (tone || "neutral");
    elements.verdictText.textContent = label;
    elements.verdictScore.textContent = score;
  }

  function renderEvidence(evidence) {
    elements.evidenceList.innerHTML = (evidence || []).map(function (item) {
      return '<div class="evidence-item ' + escapeHtml(item.tone || "neutral") + '"><span class="evidence-icon"></span><div class="evidence-copy"><strong>' +
        escapeHtml(item.title) + '</strong><span>' + escapeHtml(item.detail) + '</span></div></div>';
    }).join("");
  }

  function fullMetadata(track) {
    var metadata = track.metadata || {};
    var parts = [metadata.format || track.extension.toUpperCase()];
    if (metadata.sampleRate) parts.push(formatSampleRate(metadata.sampleRate));
    if (metadata.bitsPerSample) parts.push(metadata.bitsPerSample + " bit");
    if (metadata.channels) parts.push(channelLabel(metadata.channels));
    if (metadata.duration) parts.push(formatTime(metadata.duration));
    parts.push(formatBytes(track.file.size));
    return parts;
  }

  function setPlayerTrack(track) {
    if (elements.audioPlayer.dataset.trackId === track.id) return;
    elements.audioPlayer.pause();
    elements.audioPlayer.src = track.url;
    elements.audioPlayer.dataset.trackId = track.id;
    elements.audioPlayer.volume = Number(elements.volumeInput.value);
    elements.seekInput.value = "0";
    elements.currentTime.textContent = "00:00";
    elements.durationTime.textContent = track.metadata.duration ? formatTime(track.metadata.duration) : "00:00";
  }

  function togglePlayback() {
    var track = getSelectedTrack();
    if (!track) return;
    if (elements.audioPlayer.paused) {
      elements.audioPlayer.play().catch(function () { showToast("浏览器无法播放这个音频格式。", true); });
    } else {
      elements.audioPlayer.pause();
    }
  }

  function updateTransport() {
    var duration = elements.audioPlayer.duration;
    var current = elements.audioPlayer.currentTime || 0;
    elements.currentTime.textContent = formatTime(current);
    elements.durationTime.textContent = isFinite(duration) ? formatTime(duration) : "00:00";
    elements.seekInput.value = isFinite(duration) && duration > 0 ? String(Math.round((current / duration) * 1000)) : "0";
    renderSpectrum();
  }

  function invalidateAndRenderSpectrum() {
    state.renderCache = null;
    renderSpectrum();
  }

  function renderSpectrum() {
    var track = getSelectedTrack();
    if (!track || track.status !== "done" || !track.result) return;
    var canvas = elements.spectrogramCanvas;
    var rect = canvas.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var width = Math.round(rect.width * dpr);
    var height = Math.round(rect.height * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var cssWidth = rect.width;
    var cssHeight = rect.height;
    var plot = { left: 58, top: 12, right: cssWidth - 14, bottom: cssHeight - 27 };
    var maxHz = selectedMaxFrequency(track.result.metrics.nyquist);
    elements.viewRangeLabel.textContent = "0 – " + formatFrequency(maxHz);
    var cacheKey = [track.id, track.analysisVersion, maxHz, elements.rangeSelect.value, elements.paletteSelect.value].join("|");
    if (!state.renderCache || state.renderCache.key !== cacheKey) {
      state.renderCache = { key: cacheKey, image: createSpectrumImage(track.result, maxHz, Number(elements.rangeSelect.value), elements.paletteSelect.value) };
    }

    ctx.clearRect(0, 0, cssWidth, cssHeight);
    ctx.fillStyle = "#050809";
    ctx.fillRect(0, 0, cssWidth, cssHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(state.renderCache.image, plot.left, plot.top, Math.max(1, plot.right - plot.left), Math.max(1, plot.bottom - plot.top));
    drawSpectrumAxes(ctx, plot, maxHz, track.metadata.duration || 0);
    drawPlayhead(ctx, plot, track.metadata.duration || 0);
  }

  function createSpectrumImage(result, maxHz, dynamicRange, paletteName) {
    var columns = result.columns;
    var rows = result.rows;
    var matrix = result.matrix;
    var visibleRows = Math.max(1, Math.min(rows, Math.round((maxHz / result.metrics.nyquist) * rows)));
    var output = document.createElement("canvas");
    output.width = columns;
    output.height = visibleRows;
    var context = output.getContext("2d");
    var image = context.createImageData(columns, visibleRows);
    var floor = result.floorDb;

    for (var y = 0; y < visibleRows; y += 1) {
      var sourceRow = visibleRows - 1 - y;
      for (var x = 0; x < columns; x += 1) {
        var encoded = matrix[x * rows + sourceRow];
        var db = floor + (encoded / 255) * -floor;
        var intensity = clamp((db + dynamicRange) / dynamicRange, 0, 1);
        intensity = Math.pow(intensity, 1.15);
        var color = palette(intensity, paletteName);
        var index = (y * columns + x) * 4;
        image.data[index] = color[0];
        image.data[index + 1] = color[1];
        image.data[index + 2] = color[2];
        image.data[index + 3] = 255;
      }
    }
    context.putImageData(image, 0, 0);
    return output;
  }

  function palette(value, name) {
    if (name === "mono") {
      var gray = Math.round(Math.pow(value, 0.8) * 255);
      return [gray, gray, gray];
    }
    if (name === "thermal") {
      return interpolateStops(value, [[0, 3, 5, 8], [0.22, 32, 18, 47], [0.47, 117, 30, 48], [0.7, 232, 101, 42], [0.87, 255, 205, 81], [1, 255, 249, 220]]);
    }
    return interpolateStops(value, [[0, 2, 6, 9], [0.2, 7, 34, 52], [0.43, 12, 97, 113], [0.63, 36, 192, 178], [0.82, 224, 201, 77], [1, 255, 250, 220]]);
  }

  function interpolateStops(value, stops) {
    for (var i = 1; i < stops.length; i += 1) {
      if (value <= stops[i][0]) {
        var previous = stops[i - 1];
        var current = stops[i];
        var ratio = (value - previous[0]) / (current[0] - previous[0]);
        return [
          Math.round(previous[1] + (current[1] - previous[1]) * ratio),
          Math.round(previous[2] + (current[2] - previous[2]) * ratio),
          Math.round(previous[3] + (current[3] - previous[3]) * ratio)
        ];
      }
    }
    return stops[stops.length - 1].slice(1);
  }

  function drawSpectrumAxes(ctx, plot, maxHz, duration) {
    ctx.save();
    ctx.lineWidth = 1;
    ctx.font = '10px "Segoe UI", sans-serif';
    ctx.textBaseline = "middle";
    for (var i = 0; i <= 5; i += 1) {
      var y = plot.bottom - ((plot.bottom - plot.top) * i) / 5;
      ctx.strokeStyle = "rgba(190, 218, 221, .14)";
      ctx.beginPath();
      ctx.moveTo(plot.left, Math.round(y) + 0.5);
      ctx.lineTo(plot.right, Math.round(y) + 0.5);
      ctx.stroke();
      ctx.fillStyle = "#718188";
      ctx.textAlign = "right";
      ctx.fillText(formatAxisFrequency((maxHz * i) / 5), plot.left - 7, y);
    }
    ctx.textBaseline = "top";
    for (var t = 0; t <= 5; t += 1) {
      var x = plot.left + ((plot.right - plot.left) * t) / 5;
      ctx.strokeStyle = "rgba(190, 218, 221, .09)";
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, plot.top);
      ctx.lineTo(Math.round(x) + 0.5, plot.bottom);
      ctx.stroke();
      ctx.fillStyle = "#718188";
      ctx.textAlign = t === 0 ? "left" : t === 5 ? "right" : "center";
      ctx.fillText(formatTime((duration * t) / 5), x, plot.bottom + 7);
    }
    ctx.restore();
  }

  function drawPlayhead(ctx, plot, duration) {
    if (!isFinite(duration) || duration <= 0 || elements.audioPlayer.currentTime <= 0) return;
    var ratio = clamp(elements.audioPlayer.currentTime / duration, 0, 1);
    var x = plot.left + (plot.right - plot.left) * ratio;
    ctx.save();
    ctx.strokeStyle = "rgba(255, 255, 255, .88)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, plot.top);
    ctx.lineTo(Math.round(x) + 0.5, plot.bottom);
    ctx.stroke();
    ctx.restore();
  }

  function handleCanvasHover(event) {
    var track = getSelectedTrack();
    if (!track || !track.result) return;
    var rect = elements.spectrogramCanvas.getBoundingClientRect();
    var plot = { left: 58, top: 12, right: rect.width - 14, bottom: rect.height - 27 };
    var x = event.clientX - rect.left;
    var y = event.clientY - rect.top;
    if (x < plot.left || x > plot.right || y < plot.top || y > plot.bottom) {
      elements.hoverReadout.classList.add("hidden");
      return;
    }
    var timeRatio = (x - plot.left) / (plot.right - plot.left);
    var frequencyRatio = 1 - (y - plot.top) / (plot.bottom - plot.top);
    var maxHz = selectedMaxFrequency(track.result.metrics.nyquist);
    elements.hoverReadout.textContent = formatTime((track.metadata.duration || 0) * timeRatio) + "  ·  " + formatFrequency(maxHz * frequencyRatio);
    elements.hoverReadout.style.left = clamp(x + 12, 8, rect.width - 130) + "px";
    elements.hoverReadout.style.top = clamp(y - 28, 6, rect.height - 28) + "px";
    elements.hoverReadout.classList.remove("hidden");
  }

  function seekFromCanvas(event) {
    var track = getSelectedTrack();
    if (!track || !track.metadata.duration) return;
    var rect = elements.spectrogramCanvas.getBoundingClientRect();
    var left = 58;
    var right = rect.width - 14;
    var x = event.clientX - rect.left;
    if (x < left || x > right) return;
    elements.audioPlayer.currentTime = clamp((x - left) / (right - left), 0, 1) * track.metadata.duration;
    updateTransport();
  }

  function clearSpectrumCanvas() {
    var canvas = elements.spectrogramCanvas;
    var ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  function selectedMaxFrequency(nyquist) {
    var selected = elements.frequencySelect.value;
    if (selected === "auto") return nyquist;
    return Math.min(nyquist, Number(selected));
  }

  function exportReport() {
    var completed = state.tracks.filter(function (track) { return track.status === "done" && track.result; });
    if (!completed.length) return;
    var headers = ["文件", "格式", "采样率_Hz", "位深", "声道", "时长_秒", "判定", "风险分_100", "置信度_百分比", "候选截止_Hz", "截止下降_dB", "持续率_百分比", "高频延展_Hz", "摘要"];
    var rows = completed.map(function (track) {
      var metadata = track.metadata;
      var result = track.result;
      return [
        track.file.webkitRelativePath || track.file.name,
        metadata.format || track.extension.toUpperCase(),
        metadata.sampleRate || "",
        metadata.bitsPerSample || "",
        metadata.channels || "",
        metadata.duration ? metadata.duration.toFixed(3) : "",
        result.verdict.label,
        result.verdict.score,
        result.confidence,
        result.metrics.cutoffHz ? Math.round(result.metrics.cutoffHz) : "",
        result.metrics.dropDb.toFixed(2),
        Math.round(result.metrics.persistence * 100),
        Math.round(result.metrics.extensionHz),
        result.summary
      ];
    });
    var csv = "\uFEFF" + [headers].concat(rows).map(function (row) { return row.map(csvCell).join(","); }).join("\r\n");
    downloadBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), "LosslessScope-report-" + dateStamp() + ".csv");
    showToast("检测报告已导出。", false);
  }

  function csvCell(value) {
    var text = String(value == null ? "" : value);
    return '"' + text.replace(/"/g, '""') + '"';
  }

  function downloadBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function dateStamp() {
    var date = new Date();
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0"), String(date.getHours()).padStart(2, "0"), String(date.getMinutes()).padStart(2, "0")].join("");
  }

  function handleDragEnter(event) {
    event.preventDefault();
    state.dragDepth += 1;
    if (event.dataTransfer && Array.from(event.dataTransfer.types || []).indexOf("Files") >= 0) elements.dropOverlay.classList.remove("hidden");
  }

  function handleDragLeave(event) {
    event.preventDefault();
    state.dragDepth = Math.max(0, state.dragDepth - 1);
    if (state.dragDepth === 0) elements.dropOverlay.classList.add("hidden");
  }

  function handleDrop(event) {
    event.preventDefault();
    state.dragDepth = 0;
    elements.dropOverlay.classList.add("hidden");
    if (event.dataTransfer && event.dataTransfer.files) addFiles(event.dataTransfer.files);
  }

  function inspectContainer(arrayBuffer, fileName, fileSize) {
    var view = new DataView(arrayBuffer);
    var extension = getExtension(fileName);
    var metadata = { format: extension ? extension.toUpperCase() : "音频", codecKey: extension, fileSize: fileSize };
    try {
      if (view.byteLength >= 12 && (readAscii(view, 0, 4) === "RIFF" || readAscii(view, 0, 4) === "RF64") && readAscii(view, 8, 4) === "WAVE") {
        return parseWav(view, metadata);
      }
      if (view.byteLength >= 4 && readAscii(view, 0, 4) === "fLaC") return parseFlac(view, metadata);
      if (view.byteLength >= 12 && readAscii(view, 0, 4) === "FORM" && ["AIFF", "AIFC"].indexOf(readAscii(view, 8, 4)) >= 0) return parseAiff(view, metadata);
      if (extension === "mp3" || looksLikeMp3(view)) return parseMp3(view, metadata, fileSize);
      if (["m4a", "mp4"].indexOf(extension) >= 0 || (view.byteLength > 12 && readAscii(view, 4, 4) === "ftyp")) return parseMp4(view, metadata);
    } catch (error) {
      metadata.headerWarning = error.message;
    }
    return metadata;
  }

  function parseWav(view, metadata) {
    metadata.format = "WAV";
    metadata.codecKey = "wav";
    var offset = 12;
    var byteRate = 0;
    var dataSize = 0;
    while (offset + 8 <= view.byteLength) {
      var id = readAscii(view, offset, 4);
      var size = view.getUint32(offset + 4, true);
      var dataOffset = offset + 8;
      if (id === "fmt " && size >= 16 && dataOffset + 16 <= view.byteLength) {
        var audioFormat = view.getUint16(dataOffset, true);
        metadata.channels = view.getUint16(dataOffset + 2, true);
        metadata.sampleRate = view.getUint32(dataOffset + 4, true);
        byteRate = view.getUint32(dataOffset + 8, true);
        metadata.bitsPerSample = view.getUint16(dataOffset + 14, true);
        metadata.format = audioFormat === 3 ? "WAV Float" : audioFormat === 1 ? "WAV PCM" : "WAV (" + audioFormat + ")";
      } else if (id === "data") {
        dataSize = size;
        break;
      }
      offset = dataOffset + size + (size % 2);
    }
    if (byteRate && dataSize) metadata.duration = dataSize / byteRate;
    return metadata;
  }

  function parseFlac(view, metadata) {
    metadata.format = "FLAC";
    metadata.codecKey = "flac";
    var offset = 4;
    while (offset + 4 <= view.byteLength) {
      var header = view.getUint8(offset);
      var type = header & 0x7f;
      var length = (view.getUint8(offset + 1) << 16) | (view.getUint8(offset + 2) << 8) | view.getUint8(offset + 3);
      var dataOffset = offset + 4;
      if (type === 0 && length >= 34 && dataOffset + 18 <= view.byteLength) {
        var packed = 0n;
        for (var i = 10; i < 18; i += 1) packed = (packed << 8n) | BigInt(view.getUint8(dataOffset + i));
        metadata.sampleRate = Number((packed >> 44n) & 0xfffffn);
        metadata.channels = Number((packed >> 41n) & 0x7n) + 1;
        metadata.bitsPerSample = Number((packed >> 36n) & 0x1fn) + 1;
        var totalSamples = Number(packed & 0xfffffffffn);
        if (metadata.sampleRate && totalSamples) metadata.duration = totalSamples / metadata.sampleRate;
        break;
      }
      offset = dataOffset + length;
      if (header & 0x80) break;
    }
    return metadata;
  }

  function parseAiff(view, metadata) {
    metadata.format = readAscii(view, 8, 4) === "AIFC" ? "AIFC" : "AIFF";
    metadata.codecKey = "aiff";
    var offset = 12;
    while (offset + 8 <= view.byteLength) {
      var id = readAscii(view, offset, 4);
      var size = view.getUint32(offset + 4, false);
      var dataOffset = offset + 8;
      if (id === "COMM" && size >= 18 && dataOffset + 18 <= view.byteLength) {
        metadata.channels = view.getUint16(dataOffset, false);
        var frames = view.getUint32(dataOffset + 2, false);
        metadata.bitsPerSample = view.getUint16(dataOffset + 6, false);
        metadata.sampleRate = Math.round(readExtended80(view, dataOffset + 8));
        if (metadata.sampleRate) metadata.duration = frames / metadata.sampleRate;
        break;
      }
      offset = dataOffset + size + (size % 2);
    }
    return metadata;
  }

  function readExtended80(view, offset) {
    var exponentWord = view.getUint16(offset, false);
    var sign = exponentWord & 0x8000 ? -1 : 1;
    var exponent = exponentWord & 0x7fff;
    var high = view.getUint32(offset + 2, false);
    var low = view.getUint32(offset + 6, false);
    if (exponent === 0 && high === 0 && low === 0) return 0;
    var mantissa = high * 4294967296 + low;
    return sign * mantissa * Math.pow(2, exponent - 16383 - 63);
  }

  function looksLikeMp3(view) {
    var start = id3Offset(view);
    return start + 1 < view.byteLength && view.getUint8(start) === 0xff && (view.getUint8(start + 1) & 0xe0) === 0xe0;
  }

  function parseMp3(view, metadata, fileSize) {
    var start = id3Offset(view);
    var limit = Math.min(view.byteLength - 4, start + 1024 * 1024);
    for (var offset = start; offset < limit; offset += 1) {
      var header = view.getUint32(offset, false);
      if ((header & 0xffe00000) !== 0xffe00000) continue;
      var versionBits = (header >>> 19) & 3;
      var layerBits = (header >>> 17) & 3;
      var bitrateIndex = (header >>> 12) & 15;
      var sampleIndex = (header >>> 10) & 3;
      if (versionBits === 1 || layerBits !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || sampleIndex === 3) continue;
      var version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
      var rates = version === 1 ? [44100, 48000, 32000] : version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000];
      var bitrateTable = version === 1 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
      var mode = (header >>> 6) & 3;
      metadata.format = "MP3";
      metadata.codecKey = "mp3";
      metadata.sampleRate = rates[sampleIndex];
      metadata.bitrate = bitrateTable[bitrateIndex];
      metadata.channels = mode === 3 ? 1 : 2;
      if (metadata.bitrate) metadata.duration = fileSize / (metadata.bitrate * 125);
      return metadata;
    }
    metadata.format = "MP3";
    metadata.codecKey = "mp3";
    return metadata;
  }

  function id3Offset(view) {
    if (view.byteLength < 10 || readAscii(view, 0, 3) !== "ID3") return 0;
    return 10 + ((view.getUint8(6) & 0x7f) << 21) + ((view.getUint8(7) & 0x7f) << 14) + ((view.getUint8(8) & 0x7f) << 7) + (view.getUint8(9) & 0x7f);
  }

  function parseMp4(view, metadata) {
    var alacAt = findAsciiNearEdges(view, "alac");
    var mp4aAt = findAsciiNearEdges(view, "mp4a");
    var entryAt = alacAt >= 4 ? alacAt : mp4aAt;
    var isAlac = alacAt >= 4 && (mp4aAt < 4 || alacAt <= mp4aAt);
    metadata.format = isAlac ? "ALAC / M4A" : "AAC / M4A";
    metadata.codecKey = isAlac ? "alac" : "aac";
    if (entryAt >= 4) {
      var atomStart = entryAt - 4;
      if (atomStart + 36 <= view.byteLength) {
        metadata.channels = view.getUint16(atomStart + 24, false);
        metadata.bitsPerSample = view.getUint16(atomStart + 26, false);
        var fixedRate = view.getUint32(atomStart + 32, false);
        var rate = fixedRate >>> 16;
        if (rate >= 8000 && rate <= 384000) metadata.sampleRate = rate;
      }
    }
    return metadata;
  }

  function findAsciiNearEdges(view, text) {
    var chunk = 8 * 1024 * 1024;
    var firstEnd = Math.min(view.byteLength, chunk);
    var found = findAscii(view, text, 0, firstEnd);
    if (found >= 0 || view.byteLength <= chunk) return found;
    return findAscii(view, text, Math.max(0, view.byteLength - chunk), view.byteLength);
  }

  function findAscii(view, text, start, end) {
    outer: for (var i = start; i <= end - text.length; i += 1) {
      for (var j = 0; j < text.length; j += 1) if (view.getUint8(i + j) !== text.charCodeAt(j)) continue outer;
      return i;
    }
    return -1;
  }

  function readAscii(view, offset, length) {
    var result = "";
    for (var i = 0; i < length && offset + i < view.byteLength; i += 1) result += String.fromCharCode(view.getUint8(offset + i));
    return result;
  }

  function isProcessing(track) {
    return ["decoding", "sampling", "analyzing"].indexOf(track.status) >= 0;
  }

  function formatSampleRate(value) {
    if (!value) return "—";
    return value % 1000 === 0 ? (value / 1000).toFixed(0) + " kHz" : (value / 1000).toFixed(1) + " kHz";
  }

  function formatFrequency(value) {
    if (!isFinite(value) || value <= 0) return "—";
    return value >= 1000 ? (value / 1000).toFixed(1) + " kHz" : Math.round(value) + " Hz";
  }

  function formatAxisFrequency(value) {
    if (value === 0) return "0";
    return value >= 1000 ? (value / 1000).toFixed(value >= 10000 ? 0 : 1) + "k" : Math.round(value) + "";
  }

  function formatSignedDb(value) {
    return (isFinite(value) ? value : 0).toFixed(1) + " dB";
  }

  function formatTime(value) {
    value = isFinite(value) && value > 0 ? value : 0;
    var hours = Math.floor(value / 3600);
    var minutes = Math.floor((value % 3600) / 60);
    var seconds = Math.floor(value % 60);
    return hours > 0 ? String(hours).padStart(2, "0") + ":" + String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0") : String(minutes).padStart(2, "0") + ":" + String(seconds).padStart(2, "0");
  }

  function formatBytes(bytes) {
    if (!isFinite(bytes) || bytes <= 0) return "0 B";
    var units = ["B", "KB", "MB", "GB"];
    var index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, index)).toFixed(index >= 2 ? 1 : 0) + " " + units[index];
  }

  function channelLabel(channels) {
    if (channels === 1) return "单声道";
    if (channels === 2) return "立体声";
    return channels + " 声道";
  }

  function getExtension(name) {
    var match = String(name || "").toLowerCase().match(/\.([a-z0-9]+)$/);
    return match ? match[1] : "";
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (character) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character];
    });
  }

  function friendlyError(error) {
    var message = error && error.message ? error.message : String(error || "未知错误");
    if (/decode|encoding|Unable to decode/i.test(message)) return "浏览器无法解码该格式或文件已损坏。FLAC、WAV、MP3 和常见 M4A 的兼容性最好。";
    if (/memory|allocation/i.test(message)) return "文件过大，浏览器内存不足。可尝试关闭其他页面后重新分析。";
    return message;
  }

  function showToast(message, isError) {
    var toast = document.createElement("div");
    toast.className = "toast" + (isError ? " error" : "");
    toast.textContent = message;
    elements.toastStack.appendChild(toast);
    setTimeout(function () { toast.remove(); }, 3600);
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function debounce(fn, delay) {
    var timer = 0;
    return function () {
      var args = arguments;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(null, args); }, delay);
    };
  }
}());
