// Guest photo gallery: camera/library capture, compression, upload, grid, lightbox.
(function () {
  var form = document.querySelector("[data-photos-form]");
  if (!form) return;

  var MAX_EDGE = 2000;
  var JPEG_QUALITY = 0.85;
  var MAX_PHOTO_BYTES = 5000000;
  var MAX_VIDEO_BYTES = 52428800;
  var PHOTO_TYPES = {
    "image/jpeg": true,
    "image/jpg": true,
    "image/png": true,
    "image/webp": true
  };
  var VIDEO_TYPES = {
    "video/mp4": true,
    "video/quicktime": true,
    "video/mov": true,
    "video/webm": true
  };
  var pending = [];
  var gallery = [];
  var nextCursor = "";
  var lightboxIndex = 0;
  var status = form.querySelector("[data-form-status]");
  var submit = form.querySelector("button[type=submit]");
  var preview = form.querySelector("[data-photo-preview]");
  var photoStatus = form.querySelector("[data-photo-status]");
  var photoError = form.querySelector("[data-photo-error]");
  var cameraInput = form.querySelector("[data-photo-camera-input]");
  var libraryInput = form.querySelector("[data-photo-library-input]");
  var progressWrap = form.querySelector("[data-upload-progress]");
  var progressLabel = form.querySelector("[data-upload-progress-label]");
  var progressBar = form.querySelector("[data-upload-progress-bar]");
  var grid = document.querySelector("[data-guest-grid]");
  var empty = document.querySelector("[data-photos-empty]");
  var loadError = document.querySelector("[data-photos-load-error]");
  var moreButton = document.querySelector("[data-photos-more]");
  var dialog = document.querySelector("[data-guest-lightbox]");
  var frame = dialog ? dialog.querySelector("[data-guest-lightbox-img]") : null;
  var videoFrame = dialog ? dialog.querySelector("[data-guest-lightbox-video]") : null;
  var captionNode = dialog ? dialog.querySelector("[data-guest-lightbox-caption]") : null;

  function setStatus(message, isError) {
    if (!status) return;
    status.hidden = !message;
    status.classList.toggle("is-error", Boolean(isError));
    status.textContent = message || "";
  }

  function setPhotoStatus(message) {
    if (!photoStatus) return;
    photoStatus.hidden = !message;
    photoStatus.textContent = message || "";
  }

  function setPhotoError(message) {
    if (!photoError) return;
    photoError.hidden = !message;
    photoError.textContent = message || "";
  }

  function setUploadProgress(visible, label, ratio) {
    if (!progressWrap) return;
    progressWrap.hidden = !visible;
    if (progressLabel) progressLabel.textContent = label || "";
    if (progressBar) {
      var pct = Math.max(0, Math.min(100, Math.round((ratio || 0) * 100)));
      progressBar.style.width = pct + "%";
    }
  }

  function monthYear(iso) {
    var date = new Date(iso);
    if (isNaN(date.getTime())) return "";
    try {
      return new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric" }).format(date);
    } catch (error) {
      return "";
    }
  }

  function photoCaption(photo) {
    var parts = [];
    if (photo.guestName) parts.push(photo.guestName);
    if (photo.caption) parts.push(photo.caption);
    var when = monthYear(photo.uploadedAt);
    if (when) parts.push(when);
    return parts.join(" · ");
  }

  function fileExt(file) {
    var name = String((file && file.name) || "").toLowerCase();
    var dot = name.lastIndexOf(".");
    return dot >= 0 ? name.slice(dot + 1) : "";
  }

  function isVideoFile(file) {
    var type = String((file && file.type) || "").toLowerCase();
    if (VIDEO_TYPES[type]) return true;
    if (type.indexOf("video/") === 0) return true;
    var ext = fileExt(file);
    return ext === "mp4" || ext === "mov" || ext === "webm";
  }

  function isPhotoFile(file) {
    var type = String((file && file.type) || "").toLowerCase();
    if (PHOTO_TYPES[type]) return true;
    if (type.indexOf("image/") === 0) return true;
    var ext = fileExt(file);
    return ext === "jpg" || ext === "jpeg" || ext === "png" || ext === "webp";
  }

  function videoContentType(file) {
    var type = String((file && file.type) || "").toLowerCase();
    if (type === "video/mov") return "video/quicktime";
    if (VIDEO_TYPES[type]) return type === "video/quicktime" ? "video/quicktime" : type;
    var ext = fileExt(file);
    if (ext === "mov") return "video/quicktime";
    if (ext === "webm") return "video/webm";
    return "video/mp4";
  }

  function videoFilename(file, type) {
    var ext = fileExt(file);
    if (ext === "mov" || type === "video/quicktime") return "guest-video.mov";
    if (ext === "webm" || type === "video/webm") return "guest-video.webm";
    return "guest-video.mp4";
  }

  function isVideoItem(photo) {
    return photo && (photo.kind === "video" || String(photo.contentType || "").indexOf("video/") === 0);
  }

  function loadImageElement(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var image = new Image();
      image.onload = function () {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error("image"));
      };
      image.src = url;
    });
  }

  function decodeImage(file) {
    if (window.createImageBitmap) {
      var oriented = { imageOrientation: "from-image" };
      return createImageBitmap(file, oriented).catch(function () {
        return createImageBitmap(file).catch(function () {
          return loadImageElement(file);
        });
      });
    }
    return loadImageElement(file);
  }

  function canvasToJpeg(canvas, quality) {
    return new Promise(function (resolve, reject) {
      if (!canvas.toBlob) {
        try {
          var dataUrl = canvas.toDataURL("image/jpeg", quality);
          var comma = dataUrl.indexOf(",");
          var raw = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
          var binary = atob(raw);
          var bytes = new Uint8Array(binary.length);
          for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
          resolve(new Blob([bytes], { type: "image/jpeg" }));
        } catch (error) {
          reject(error);
        }
        return;
      }
      canvas.toBlob(function (blob) {
        if (blob) resolve(blob);
        else reject(new Error("blob"));
      }, "image/jpeg", quality);
    });
  }

  function compressFile(file) {
    return decodeImage(file).then(function (source) {
      var width = source.width || source.naturalWidth;
      var height = source.height || source.naturalHeight;
      if (!width || !height) throw new Error("size");
      var scale = Math.min(1, MAX_EDGE / Math.max(width, height));
      var canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      var context = canvas.getContext("2d");
      if (!context) throw new Error("canvas");
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      if (source.close) source.close();
      return canvasToJpeg(canvas, JPEG_QUALITY).then(function (blob) {
        canvas.width = 0;
        canvas.height = 0;
        if (!blob || blob.size > MAX_PHOTO_BYTES) throw new Error("size");
        return blob;
      });
    });
  }

  function clearPending() {
    pending.forEach(function (item) {
      if (item.url) URL.revokeObjectURL(item.url);
    });
    pending = [];
    renderPreview();
  }

  function renderPreview() {
    if (!preview) return;
    preview.querySelectorAll("[data-photo-thumb]").forEach(function (node) {
      node.remove();
    });
    pending.forEach(function (item, index) {
      var tile = document.createElement("div");
      tile.className = "photo-thumb";
      tile.setAttribute("data-photo-thumb", "");
      if (item.kind === "video") {
        var video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.setAttribute("playsinline", "");
        video.setAttribute("muted", "");
        video.preload = "metadata";
        video.src = item.url ? item.url + "#t=0.1" : "";
        video.setAttribute("aria-label", "Selected video " + (index + 1));
        tile.appendChild(video);
        var badge = document.createElement("span");
        badge.className = "photo-video-badge";
        badge.textContent = "Video";
        tile.appendChild(badge);
      } else {
        var image = document.createElement("img");
        image.alt = "Selected photo " + (index + 1);
        image.src = item.url;
        tile.appendChild(image);
      }
      var remove = document.createElement("button");
      remove.type = "button";
      remove.className = "photo-remove";
      remove.setAttribute("aria-label", item.kind === "video" ? "Remove video " + (index + 1) : "Remove photo " + (index + 1));
      remove.textContent = "×";
      remove.addEventListener("click", function () {
        if (item.url) URL.revokeObjectURL(item.url);
        pending.splice(index, 1);
        renderPreview();
      });
      tile.appendChild(remove);
      preview.appendChild(tile);
    });
  }

  function addFiles(fileList, source) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return Promise.resolve();
    setPhotoError("");
    setPhotoStatus(files.length === 1 ? "Preparing file…" : "Preparing files…");
    setStatus(files.length === 1 ? "Preparing file…" : "Preparing files…", false);
    return files.reduce(function (chain, file) {
      return chain.then(function () {
        if (!file) throw new Error("file");
        if (isVideoFile(file)) {
          if (file.size > MAX_VIDEO_BYTES) throw new Error("video-size");
          var type = videoContentType(file);
          var blob = file;
          if (!file.type) blob = new Blob([file], { type: type });
          var url = "";
          try {
            url = URL.createObjectURL(blob);
          } catch (error) {
            url = "";
          }
          pending.push({
            blob: blob,
            url: url,
            source: source,
            kind: "video",
            filename: videoFilename(file, type),
            contentType: type
          });
          return;
        }
        if (!isPhotoFile(file)) throw new Error("type");
        return compressFile(file).then(function (blob) {
          var url = "";
          try {
            url = URL.createObjectURL(blob);
          } catch (error) {
            url = "";
          }
          pending.push({ blob: blob, url: url, source: source, kind: "photo", filename: "guest-photo.jpg" });
        });
      });
    }, Promise.resolve()).then(function () {
      renderPreview();
      setPhotoStatus("");
      if (status && /^Preparing files?…$/.test(status.textContent || "")) setStatus("", false);
    }).catch(function (error) {
      renderPreview();
      setPhotoStatus("");
      var message = error && error.message === "video-size"
        ? "That video is too large. Please choose a short video up to 50 MB."
        : "Could not use that file. Please try another photo or a short MP4, MOV, or WebM video.";
      setPhotoError(message);
      setStatus(message, true);
    });
  }

  function bindInput(input, source) {
    if (!input) return;
    input.addEventListener("change", function () {
      var files = Array.prototype.slice.call(input.files || []);
      addFiles(files, source).then(function () {
        input.value = "";
      }, function () {
        input.value = "";
      });
    });
  }

  function renderGallery() {
    if (!grid) return;
    grid.textContent = "";
    if (empty) empty.hidden = gallery.length > 0;
    if (moreButton) moreButton.hidden = !nextCursor;
    gallery.forEach(function (photo, index) {
      var card = document.createElement("figure");
      card.className = "guest-photo-card";
      var button = document.createElement("button");
      button.type = "button";
      button.className = "guest-photo-shot";
      button.setAttribute("data-guest-shot", "");
      if (isVideoItem(photo)) {
        button.classList.add("is-video");
        var video = document.createElement("video");
        video.src = photo.imageUrl + "#t=0.1";
        video.preload = "metadata";
        video.muted = true;
        video.playsInline = true;
        video.setAttribute("muted", "");
        video.setAttribute("playsinline", "");
        video.setAttribute("aria-label", photo.caption || photo.guestName || "Guest video");
        button.appendChild(video);
        var play = document.createElement("span");
        play.className = "guest-video-play";
        play.setAttribute("aria-hidden", "true");
        button.appendChild(play);
        button.setAttribute("aria-label", "Play guest video");
      } else {
        var image = document.createElement("img");
        image.src = photo.imageUrl;
        image.alt = photo.caption || photo.guestName || "Guest photo";
        image.loading = index < 6 ? "eager" : "lazy";
        button.appendChild(image);
      }
      button.addEventListener("click", function () {
        showLightbox(index);
      });
      card.appendChild(button);
      var meta = document.createElement("figcaption");
      meta.className = "guest-photo-meta";
      if (photo.guestName) {
        var name = document.createElement("strong");
        name.textContent = photo.guestName;
        meta.appendChild(name);
      }
      if (photo.caption) {
        var caption = document.createElement("span");
        caption.textContent = photo.caption;
        meta.appendChild(caption);
      }
      var when = monthYear(photo.uploadedAt);
      if (when) {
        var stamp = document.createElement("span");
        stamp.className = "guest-photo-when";
        stamp.textContent = when;
        meta.appendChild(stamp);
      }
      if (meta.childNodes.length) card.appendChild(meta);
      grid.appendChild(card);
    });
  }

  function stopLightboxVideo() {
    if (!videoFrame) return;
    try {
      videoFrame.pause();
    } catch (error) {}
    videoFrame.removeAttribute("src");
    try {
      videoFrame.load();
    } catch (error) {}
    videoFrame.hidden = true;
  }

  function showLightbox(next) {
    if (!dialog || !gallery.length) return;
    stopLightboxVideo();
    if (frame) {
      frame.hidden = true;
      frame.removeAttribute("src");
    }
    lightboxIndex = (next + gallery.length) % gallery.length;
    var photo = gallery[lightboxIndex];
    if (isVideoItem(photo) && videoFrame) {
      videoFrame.hidden = false;
      videoFrame.src = photo.imageUrl;
      videoFrame.setAttribute("aria-label", photo.caption || photo.guestName || "Guest video");
    } else if (frame) {
      frame.hidden = false;
      frame.src = photo.imageUrl;
      frame.alt = photo.caption || photo.guestName || "Guest photo";
    }
    if (captionNode) captionNode.textContent = photoCaption(photo);
    if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
  }

  function galleryUrl(fresh, cursor) {
    var params = [];
    if (fresh) params.push("fresh=1");
    if (cursor) params.push("cursor=" + encodeURIComponent(cursor));
    return "/api/photos" + (params.length ? "?" + params.join("&") : "");
  }

  function loadGallery(options) {
    var append = Boolean(options && options.append);
    var fresh = Boolean(options && options.fresh);
    if (loadError) loadError.hidden = true;
    if (moreButton) moreButton.disabled = true;
    return fetch(galleryUrl(fresh, append ? nextCursor : ""), { headers: { accept: "application/json" } })
      .then(function (response) {
        return response.json().then(function (body) {
          return { ok: response.ok, body: body };
        });
      })
      .then(function (result) {
        if (!result.ok || !result.body || !Array.isArray(result.body.photos)) {
          throw new Error("load");
        }
        if (append) {
          var seen = {};
          gallery.forEach(function (photo) { seen[photo.id] = true; });
          result.body.photos.forEach(function (photo) {
            if (!seen[photo.id]) gallery.push(photo);
          });
        } else {
          gallery = result.body.photos;
        }
        nextCursor = result.body.nextCursor || "";
        renderGallery();
      })
      .catch(function () {
        if (!append) {
          if (empty) empty.hidden = true;
          if (loadError) loadError.hidden = false;
        }
      })
      .then(function () {
        if (moreButton) moreButton.disabled = false;
      });
  }

  function uploadOne(item, guestName, caption, company, onProgress) {
    return new Promise(function (resolve) {
      var xhr = new XMLHttpRequest();
      xhr.upload.onprogress = function (event) {
        if (!onProgress) return;
        if (event.lengthComputable && event.total) onProgress(event.loaded / event.total);
        else onProgress(0);
      };
      xhr.onload = function () {
        var body = {};
        try {
          body = JSON.parse(xhr.responseText || "{}");
        } catch (error) {
          body = {};
        }
        resolve({ ok: xhr.status >= 200 && xhr.status < 300, body: body });
      };
      xhr.onerror = function () {
        resolve({ ok: false, body: {} });
      };
      if (item.kind === "video") {
        xhr.open("POST", "/api/photos/video");
        xhr.setRequestHeader("accept", "application/json");
        xhr.setRequestHeader("content-type", item.contentType || "application/octet-stream");
        xhr.setRequestHeader("X-Guest-Name", encodeURIComponent(guestName || ""));
        xhr.setRequestHeader("X-Caption", encodeURIComponent(caption || ""));
        xhr.setRequestHeader("X-Company", encodeURIComponent(company || ""));
        xhr.setRequestHeader("X-Source", encodeURIComponent(item.source || ""));
        xhr.send(item.blob);
        return;
      }
      var data = new FormData();
      data.append("photo", item.blob, item.filename || "guest-photo.jpg");
      data.append("guestName", guestName);
      data.append("caption", caption);
      data.append("company", company);
      data.append("source", item.source || "");
      xhr.open("POST", "/api/photos");
      xhr.setRequestHeader("accept", "application/json");
      xhr.send(data);
    });
  }

  bindInput(cameraInput, "camera");
  bindInput(libraryInput, "library");
  if (moreButton) {
    moreButton.addEventListener("click", function () {
      loadGallery({ append: true });
    });
  }

  if (dialog) {
    var prev = dialog.querySelector("[data-guest-prev]");
    var next = dialog.querySelector("[data-guest-next]");
    var close = dialog.querySelector("[data-guest-close]");
    if (prev) prev.addEventListener("click", function () { showLightbox(lightboxIndex - 1); });
    if (next) next.addEventListener("click", function () { showLightbox(lightboxIndex + 1); });
    if (close) close.addEventListener("click", function () { dialog.close(); });
    dialog.addEventListener("keydown", function (event) {
      if (event.key === "ArrowLeft") showLightbox(lightboxIndex - 1);
      if (event.key === "ArrowRight") showLightbox(lightboxIndex + 1);
    });
    dialog.addEventListener("close", function () {
      stopLightboxVideo();
      if (frame) {
        frame.removeAttribute("src");
        frame.hidden = false;
      }
    });
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (!pending.length) {
      setStatus("Please take a photo or video, or choose one from your library.", true);
      return;
    }
    if (submit) {
      submit.disabled = true;
      submit.textContent = "Uploading…";
    }
    var guestName = ((form.querySelector("[name=guestName]") || {}).value || "").trim();
    var caption = ((form.querySelector("[name=caption]") || {}).value || "").trim();
    var company = ((form.querySelector("[name=company]") || {}).value || "").trim();
    var total = pending.length;
    var uploaded = [];
    setStatus(total === 1 ? "Uploading…" : "Uploading 1 of " + total + "…", false);
    setUploadProgress(true, total === 1 ? "Uploading…" : "Uploading 1 of " + total + "…", 0);

    pending.reduce(function (chain, item, index) {
      return chain.then(function () {
        var noun = item.kind === "video" ? "video" : "photo";
        var label = total === 1
          ? "Uploading " + noun + "…"
          : "Uploading " + noun + " " + (index + 1) + " of " + total + "…";
        setStatus(label, false);
        setUploadProgress(true, label, 0);
        return uploadOne(item, guestName, caption, company, function (ratio) {
          var pct = Math.round(ratio * 100);
          var progressLabelText = item.kind === "video"
            ? "Uploading video... " + pct + "%"
            : label.replace("…", "") + " " + pct + "%";
          setStatus(progressLabelText, false);
          setUploadProgress(true, progressLabelText, ratio);
        }).then(function (result) {
          if (!result.ok || !result.body || !result.body.ok || !result.body.photo) {
            throw new Error((result.body && result.body.error) || "Could not upload that file. Please try again.");
          }
          uploaded.push(result.body.photo);
          gallery = [result.body.photo].concat(gallery.filter(function (photo) {
            return photo.id !== result.body.photo.id;
          }));
          renderGallery();
          loadGallery({ fresh: true });
        });
      });
    }, Promise.resolve()).then(function () {
      clearPending();
      setUploadProgress(false, "", 0);
      var videos = uploaded.filter(isVideoItem).length;
      var photos = uploaded.length - videos;
      var thanks = "Thank you. Your upload is in the gallery.";
      if (uploaded.length === 1 && videos === 1) thanks = "Thank you. Your video is in the gallery.";
      else if (uploaded.length === 1) thanks = "Thank you. Your photo is in the gallery.";
      else if (videos && photos) thanks = "Thank you. Your photos and videos are in the gallery.";
      else if (videos) thanks = "Thank you. Your videos are in the gallery.";
      else thanks = "Thank you. Your photos are in the gallery.";
      setStatus(thanks, false);
    }).catch(function (error) {
      setUploadProgress(false, "", 0);
      setStatus(error && error.message ? error.message : "Could not upload that file. Please try again.", true);
    }).finally(function () {
      if (submit) {
        submit.disabled = false;
        submit.textContent = "Upload";
      }
    });
  });

  loadGallery();
})();
