window.LOSSLESS_SCOPE_WORKER = String.raw`
"use strict";

var DB_FLOOR = -140;

self.onmessage = function (event) {
  var message = event.data;
  if (!message || message.type !== "analyze") return;

  try {
    var windows = new Float32Array(message.windows);
    var result = analyzeWindows(windows, message.columns, message.fftSize, message.sampleRate, message.extension || "", message.id);
    self.postMessage({ type: "complete", id: message.id, result: result }, [result.matrix.buffer]);
  } catch (error) {
    self.postMessage({ type: "error", id: message.id, message: error && error.message ? error.message : String(error) });
  }
};

function analyzeWindows(windows, columns, fftSize, sampleRate, extension, jobId) {
  var rows = 512;
  var nyquist = sampleRate / 2;
  var matrix = new Uint8Array(columns * rows);
  var real = new Float64Array(fftSize);
  var imag = new Float64Array(fftSize);
  var hann = new Float64Array(fftSize);
  var windowSum = 0;
  var totalSquare = 0;
  var totalSamples = 0;

  for (var i = 0; i < fftSize; i += 1) {
    hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftSize - 1));
    windowSum += hann[i];
  }

  for (var column = 0; column < columns; column += 1) {
    var offset = column * fftSize;
    for (var n = 0; n < fftSize; n += 1) {
      var sample = windows[offset + n] || 0;
      totalSquare += sample * sample;
      totalSamples += 1;
      real[n] = sample * hann[n];
      imag[n] = 0;
    }

    fft(real, imag);
    var fftBins = fftSize / 2;
    for (var row = 0; row < rows; row += 1) {
      var startBin = Math.max(1, Math.floor((row / rows) * fftBins));
      var endBin = Math.max(startBin + 1, Math.floor(((row + 1) / rows) * fftBins));
      var maxMagnitude = 0;
      for (var bin = startBin; bin < endBin; bin += 1) {
        var magnitude = Math.sqrt(real[bin] * real[bin] + imag[bin] * imag[bin]) / (windowSum / 2);
        if (magnitude > maxMagnitude) maxMagnitude = magnitude;
      }
      var db = maxMagnitude > 0 ? 20 * Math.log10(maxMagnitude) : DB_FLOOR;
      var normalized = Math.max(0, Math.min(255, Math.round(((db - DB_FLOOR) / -DB_FLOOR) * 255)));
      matrix[column * rows + row] = normalized;
    }

    if (column % 20 === 0 || column === columns - 1) {
      self.postMessage({ type: "progress", id: jobId, progress: (column + 1) / columns });
    }
  }

  var profile = percentileProfile(matrix, columns, rows, 0.72);
  var metrics = inspectSpectrum(profile, matrix, columns, rows, sampleRate);
  metrics.rmsDb = totalSquare > 0 ? 10 * Math.log10(totalSquare / Math.max(1, totalSamples)) : DB_FLOOR;
  var classification = classify(metrics, sampleRate, extension);

  return {
    rows: rows,
    columns: columns,
    floorDb: DB_FLOOR,
    matrix: matrix,
    profile: Array.from(profile),
    metrics: metrics,
    verdict: classification.verdict,
    confidence: classification.confidence,
    summary: classification.summary,
    evidence: classification.evidence
  };
}

function fft(real, imag) {
  var n = real.length;
  var j = 0;
  for (var i = 1; i < n; i += 1) {
    var bit = n >> 1;
    while (j & bit) {
      j ^= bit;
      bit >>= 1;
    }
    j ^= bit;
    if (i < j) {
      var tmpReal = real[i];
      real[i] = real[j];
      real[j] = tmpReal;
      var tmpImag = imag[i];
      imag[i] = imag[j];
      imag[j] = tmpImag;
    }
  }

  for (var length = 2; length <= n; length <<= 1) {
    var angle = (-2 * Math.PI) / length;
    var wLengthReal = Math.cos(angle);
    var wLengthImag = Math.sin(angle);
    for (var start = 0; start < n; start += length) {
      var wReal = 1;
      var wImag = 0;
      for (var k = 0; k < length / 2; k += 1) {
        var evenIndex = start + k;
        var oddIndex = evenIndex + length / 2;
        var oddReal = real[oddIndex] * wReal - imag[oddIndex] * wImag;
        var oddImag = real[oddIndex] * wImag + imag[oddIndex] * wReal;
        var evenReal = real[evenIndex];
        var evenImag = imag[evenIndex];
        real[evenIndex] = evenReal + oddReal;
        imag[evenIndex] = evenImag + oddImag;
        real[oddIndex] = evenReal - oddReal;
        imag[oddIndex] = evenImag - oddImag;
        var nextWReal = wReal * wLengthReal - wImag * wLengthImag;
        wImag = wReal * wLengthImag + wImag * wLengthReal;
        wReal = nextWReal;
      }
    }
  }
}

function percentileProfile(matrix, columns, rows, percentile) {
  var profile = new Float32Array(rows);
  var values = new Uint8Array(columns);
  var index = Math.max(0, Math.min(columns - 1, Math.floor((columns - 1) * percentile)));
  for (var row = 0; row < rows; row += 1) {
    for (var column = 0; column < columns; column += 1) values[column] = matrix[column * rows + row];
    values.sort();
    profile[row] = DB_FLOOR + (values[index] / 255) * -DB_FLOOR;
  }
  return smoothProfile(profile);
}

function smoothProfile(profile) {
  var result = new Float32Array(profile.length);
  for (var i = 0; i < profile.length; i += 1) {
    var sum = 0;
    var count = 0;
    for (var j = Math.max(0, i - 2); j <= Math.min(profile.length - 1, i + 2); j += 1) {
      sum += profile[j];
      count += 1;
    }
    result[i] = sum / count;
  }
  return result;
}

function inspectSpectrum(profile, matrix, columns, rows, sampleRate) {
  var nyquist = sampleRate / 2;
  var upperSearch = Math.min(nyquist - 900, 26000);
  var best = { frequency: 0, dropDb: 0, belowDb: DB_FLOOR, aboveDb: DB_FLOOR, persistence: 0 };

  if (upperSearch > 10500) {
    for (var row = hzToRow(10000, nyquist, rows); row < hzToRow(upperSearch, nyquist, rows); row += 1) {
      var frequency = rowToHz(row, nyquist, rows);
      var below = bandMedian(profile, frequency - 950, frequency - 250, nyquist);
      var above = bandMedian(profile, frequency + 250, frequency + 950, nyquist);
      var drop = below - above;
      var persistence = cutoffPersistence(matrix, columns, rows, nyquist, frequency, below);
      var quality = drop + Math.min(18, persistence * 18) + (above < -82 ? 5 : 0);
      var bestQuality = best.dropDb + Math.min(18, best.persistence * 18) + (best.aboveDb < -82 ? 5 : 0);
      if (quality > bestQuality && below > -94) best = { frequency: frequency, dropDb: drop, belowDb: below, aboveDb: above, persistence: persistence };
    }
  }

  var referenceDb = bandMedian(profile, 4000, Math.min(12000, nyquist * 0.62), nyquist);
  var threshold = Math.max(-98, referenceDb - 45);
  var extensionHz = 0;
  for (var i = profile.length - 1; i >= 0; i -= 1) {
    if (profile[i] >= threshold) {
      extensionHz = rowToHz(i, nyquist, rows);
      break;
    }
  }
  var topBandStart = Math.min(nyquist * 0.78, 20000);
  var topBandEnd = Math.min(nyquist - 120, 23000);
  var highBandDb = topBandEnd > topBandStart ? bandMedian(profile, topBandStart, topBandEnd, nyquist) : DB_FLOOR;

  return {
    nyquist: nyquist,
    cutoffHz: best.frequency,
    dropDb: best.dropDb,
    belowDb: best.belowDb,
    aboveDb: best.aboveDb,
    persistence: best.persistence,
    extensionHz: extensionHz,
    referenceDb: referenceDb,
    highBandDb: highBandDb,
    rmsDb: DB_FLOOR
  };
}

function cutoffPersistence(matrix, columns, rows, nyquist, frequency, profileBelow) {
  var belowStart = hzToRow(frequency - 850, nyquist, rows);
  var belowEnd = hzToRow(frequency - 250, nyquist, rows);
  var aboveStart = hzToRow(frequency + 250, nyquist, rows);
  var aboveEnd = hzToRow(frequency + 850, nyquist, rows);
  var active = 0;
  var matching = 0;

  for (var column = 0; column < columns; column += 1) {
    var below = matrixBandMean(matrix, column, rows, belowStart, belowEnd);
    var above = matrixBandMean(matrix, column, rows, aboveStart, aboveEnd);
    if (below > Math.max(-88, profileBelow - 20)) {
      active += 1;
      if (below - above >= 14) matching += 1;
    }
  }
  return active ? matching / active : 0;
}

function matrixBandMean(matrix, column, rows, start, end) {
  var total = 0;
  var count = 0;
  for (var row = Math.max(0, start); row <= Math.min(rows - 1, end); row += 1) {
    total += DB_FLOOR + (matrix[column * rows + row] / 255) * -DB_FLOOR;
    count += 1;
  }
  return count ? total / count : DB_FLOOR;
}

function bandMedian(profile, startHz, endHz, nyquist) {
  var start = hzToRow(Math.max(0, startHz), nyquist, profile.length);
  var end = hzToRow(Math.min(nyquist, endHz), nyquist, profile.length);
  var values = [];
  for (var i = start; i <= end; i += 1) values.push(profile[i]);
  values.sort(function (a, b) { return a - b; });
  return values.length ? values[Math.floor(values.length / 2)] : DB_FLOOR;
}

function hzToRow(hz, nyquist, rows) {
  return Math.max(0, Math.min(rows - 1, Math.round((hz / nyquist) * (rows - 1))));
}

function rowToHz(row, nyquist, rows) {
  return (row / (rows - 1)) * nyquist;
}

function classify(metrics, sampleRate, extension) {
  var ext = String(extension || "").toLowerCase();
  var lossyExtensions = ["mp3", "aac", "ogg", "oga", "opus", "wma", "webm"];
  var losslessExtensions = ["flac", "wav", "wave", "aiff", "aif", "alac"];
  var evidence = [];
  var confidence = 0;
  var verdict;
  var summary;
  var sharp = metrics.dropDb;
  var persistent = metrics.persistence;
  var cutoff = metrics.cutoffHz;
  var isHighRes = sampleRate >= 64000;

  evidence.push({
    tone: losslessExtensions.indexOf(ext) >= 0 ? "info" : "neutral",
    title: "输入容器：" + (ext ? ext.toUpperCase() : "未知"),
    detail: losslessExtensions.indexOf(ext) >= 0 ? "容器支持无损 PCM，但容器本身不能证明音源未经过有损转码。" : "最终判断以解码后的频谱特征为主。"
  });

  if (lossyExtensions.indexOf(ext) >= 0) {
    verdict = { key: "lossy", label: "有损编码文件", tone: "info", score: 100 };
    confidence = 99;
    summary = "文件本身采用有损编码，无需推断转码来源。";
    evidence.unshift({ tone: "info", title: "检测到有损封装/编码", detail: "该扩展名通常对应有损编码；频谱仍可用于观察编码带宽。" });
    appendSpectralEvidence(evidence, metrics);
    return { verdict: verdict, confidence: confidence, summary: summary, evidence: evidence };
  }

  if (metrics.rmsDb < -78) {
    verdict = { key: "inconclusive", label: "信号过弱，无法判定", tone: "neutral", score: 0 };
    confidence = 18;
    summary = "有效音频能量不足，频谱特征不稳定。";
    evidence.push({ tone: "warn", title: "有效信号不足", detail: "抽样窗口的平均电平约为 " + formatDb(metrics.rmsDb) + "，建议检查文件是否为空白或极低电平。" });
    return { verdict: verdict, confidence: confidence, summary: summary, evidence: evidence };
  }

  if (sampleRate < 40000) {
    verdict = { key: "inconclusive", label: "采样率不足以判定", tone: "neutral", score: 0 };
    confidence = 28;
    summary = "奈奎斯特频率较低，无法使用常见高频截止特征。";
    evidence.push({ tone: "warn", title: "可观察带宽有限", detail: "采样率为 " + (sampleRate / 1000).toFixed(1) + " kHz，最高可记录频率仅 " + (metrics.nyquist / 1000).toFixed(1) + " kHz。" });
    return { verdict: verdict, confidence: confidence, summary: summary, evidence: evidence };
  }

  var strongCutoff = sharp >= 18 && persistent >= 0.42 && metrics.aboveDb <= -72;
  var moderateCutoff = sharp >= 13 && persistent >= 0.32;
  var lossyBand = cutoff >= 13500 && cutoff <= 20800;
  var cdCeiling = isHighRes && cutoff >= 20500 && cutoff <= 23800 && sharp >= 14 && persistent >= 0.38;

  if (cdCeiling) {
    var upsampleScore = clamp(Math.round(48 + (sharp - 14) * 1.5 + persistent * 24), 45, 82);
    verdict = { key: "upsampled", label: "可能为升采样音源", tone: "warn", score: upsampleScore };
    confidence = clamp(Math.round(52 + sharp + persistent * 22), 55, 91);
    summary = "高采样率文件在接近 CD 带宽处出现持续频谱边界。";
    evidence.push({ tone: "warn", title: "高采样率与有效带宽不匹配", detail: "采样率为 " + (sampleRate / 1000).toFixed(1) + " kHz，但主要频谱边界约在 " + formatHz(cutoff) + "。这更像较低采样率来源的升采样。" });
    evidence.push({ tone: sharp >= 20 ? "bad" : "warn", title: "频谱边界跨时段持续", detail: "边界两侧下降 " + formatDb(sharp) + "，在约 " + Math.round(persistent * 100) + "% 的有效窗口中可见。" });
    appendExtensionEvidence(evidence, metrics);
    return { verdict: verdict, confidence: confidence, summary: summary, evidence: evidence };
  }

  if (strongCutoff && lossyBand) {
    var score = clamp(Math.round(54 + (sharp - 18) * 1.8 + persistent * 25 + (cutoff < 19000 ? 7 : 0)), 58, 96);
    verdict = { key: "transcode", label: "疑似有损转码", tone: "bad", score: score };
    confidence = clamp(Math.round(58 + sharp * 0.9 + persistent * 22), 62, 97);
    summary = "无损容器内出现与有损编码低通相符的持续、陡峭高频截止。";
    evidence.push({ tone: "bad", title: "检测到陡峭高频截止", detail: "约 " + formatHz(cutoff) + " 处下降 " + formatDb(sharp) + "，高于该频率的能量明显减少。" });
    evidence.push({ tone: "bad", title: "截止线具有时间一致性", detail: "约 " + Math.round(persistent * 100) + "% 的有效抽样窗口呈现相同边界，符合编码低通的常见外观。" });
    appendExtensionEvidence(evidence, metrics);
    return { verdict: verdict, confidence: confidence, summary: summary, evidence: evidence };
  }

  if (moderateCutoff && lossyBand) {
    var reviewScore = clamp(Math.round(30 + (sharp - 13) * 1.8 + persistent * 25), 31, 64);
    verdict = { key: "review", label: "需要人工复核", tone: "warn", score: reviewScore };
    confidence = clamp(Math.round(43 + sharp * 0.8 + persistent * 20), 48, 82);
    summary = "发现可疑高频边界，但强度不足以单独支持有损转码结论。";
    evidence.push({ tone: "warn", title: "存在可疑频谱边界", detail: "约 " + formatHz(cutoff) + " 处下降 " + formatDb(sharp) + "，边界持续率约 " + Math.round(persistent * 100) + "% 。" });
    evidence.push({ tone: "info", title: "需要结合录音来源", detail: "低通母带、广播源、老录音和部分 ADC 也可能形成类似边界。" });
    appendExtensionEvidence(evidence, metrics);
    return { verdict: verdict, confidence: confidence, summary: summary, evidence: evidence };
  }

  if (metrics.extensionHz < 16000 && sharp < 13) {
    verdict = { key: "inconclusive", label: "带宽较窄，无法确定", tone: "neutral", score: 18 };
    confidence = 36;
    summary = "高频延展有限，但没有发现典型的陡峭编码截止线。";
    evidence.push({ tone: "warn", title: "高频内容较少", detail: "有效频谱大致延展到 " + formatHz(metrics.extensionHz) + "，可能来自录音年代、母带低通或信号本身。" });
    evidence.push({ tone: "good", title: "未见典型硬截止", detail: "候选边界的下降仅为 " + formatDb(sharp) + "，不宜据此认定有损转码。" });
    return { verdict: verdict, confidence: confidence, summary: summary, evidence: evidence };
  }

  var cleanScore = clamp(Math.round(Math.max(2, 20 - Math.max(0, sharp - 8) - persistent * 8)), 2, 24);
  verdict = { key: "clean", label: "未见明显有损特征", tone: "good", score: cleanScore };
  confidence = clamp(Math.round(65 + Math.min(18, metrics.extensionHz / metrics.nyquist * 18) - Math.max(0, sharp - 8)), 58, 88);
  summary = "频谱中未发现稳定、陡峭且位于常见编码带宽的截止线。";
  evidence.push({ tone: "good", title: "未发现典型编码截止", detail: "最明显的候选边界下降 " + formatDb(sharp) + "，时间持续率约 " + Math.round(persistent * 100) + "% 。" });
  appendExtensionEvidence(evidence, metrics);
  evidence.push({ tone: "info", title: "结论范围", detail: "该结果表示未检出常见特征，并不等同于能够证明文件来自原始无损母带。" });
  return { verdict: verdict, confidence: confidence, summary: summary, evidence: evidence };
}

function appendSpectralEvidence(evidence, metrics) {
  if (metrics.cutoffHz > 0) {
    evidence.push({ tone: metrics.dropDb >= 16 ? "warn" : "neutral", title: "最明显频谱边界", detail: formatHz(metrics.cutoffHz) + " 附近下降 " + formatDb(metrics.dropDb) + "。" });
  }
  appendExtensionEvidence(evidence, metrics);
}

function appendExtensionEvidence(evidence, metrics) {
  var ratio = metrics.nyquist > 0 ? metrics.extensionHz / metrics.nyquist : 0;
  var tone = ratio > 0.78 ? "good" : ratio > 0.62 ? "info" : "warn";
  evidence.push({ tone: tone, title: "高频延展约 " + formatHz(metrics.extensionHz), detail: "以中频参考电平下方 45 dB 为阈值估算，占可记录带宽的 " + Math.round(ratio * 100) + "% 。" });
}

function formatHz(value) {
  if (!isFinite(value) || value <= 0) return "未知";
  return value >= 1000 ? (value / 1000).toFixed(1) + " kHz" : Math.round(value) + " Hz";
}

function formatDb(value) {
  return (isFinite(value) ? value : 0).toFixed(1) + " dB";
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
`;
