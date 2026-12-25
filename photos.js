// Guest photo gallery: camera/library capture, compression, upload, grid, lightbox.
(function () {
  var form = document.querySelector("[data-photos-form]");
  if (!form) return;

  var MAX_EDGE = 2000;
  var JPEG_QUALITY = 0.85;
  var MAX_PHOTO_BYTES = 5000000;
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
  var grid = document.querySelector("[data-guest-grid]");
  var empty = document.querySelector("[data-photos-empty]");
  var loadError = document.querySelector("[data-photos-load-error]");
  var moreButton = document.querySelector("[data-photos-more]");
  var dialog = document.querySelector("[data-guest-lightbox]");
  var frame = dialog ? dialog.querySelector("[data-guest-lightbox-img]") : null;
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
      var image = document.createElement("img");
      image.alt = "Selected photo " + (index + 1);
      image.src = item.url;
      var remove = document.createElement("button");
      remove.type = "button";
      remove.className = "photo-remove";
      remove.setAttribute("aria-label", "Remove photo " + (index + 1));
      remove.textContent = "×";
      remove.addEventListener("click", function () {
        if (item.url) URL.revokeObjectURL(item.url);
        pending.splice(index, 1);
        renderPreview();
      });
      tile.appendChild(image);
      tile.appendChild(remove);
      preview.appendChild(tile);
    });
  }

  function addFiles(fileList, source) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return Promise.resolve();
    setPhotoError("");
    setPhotoStatus(files.length === 1 ? "Preparing photo…" : "Preparing photos…");
    setStatus(files.length === 1 ? "Preparing photo…" : "Preparing photos…", false);
    return files.reduce(function (chain, file) {
      return chain.then(function () {
        if (!file) throw new Error("file");
        if (file.type && file.type.indexOf("image/") !== 0) throw new Error("type");
        return compressFile(file).then(function (blob) {
          var url = "";
          try {
            url = URL.createObjectURL(blob);
          } catch (error) {
            url = "";
          }
          pending.push({ blob: blob, url: url, source: source });
        });
      });
    }, Promise.resolve()).then(function () {
      renderPreview();
      setPhotoStatus("");
      if (status && /^Preparing photos?…$/.test(status.textContent || "")) setStatus("", false);
    }).catch(function () {
      renderPreview();
      setPhotoStatus("");
      setPhotoError("Could not use that photo. Please try another picture.");
      setStatus("Could not use that photo. Please try another picture.", true);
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
      var image = document.createElement("img");
      image.src = photo.imageUrl;
      image.alt = photo.caption || photo.guestName || "Guest photo";
      image.loading = index < 6 ? "eager" : "lazy";
      button.appendChild(image);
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

  function showLightbox(next) {
    if (!dialog || !frame || !gallery.length) return;
    lightboxIndex = (next + gallery.length) % gallery.length;
    var photo = gallery[lightboxIndex];
    frame.src = photo.imageUrl;
    frame.alt = photo.caption || photo.guestName || "Guest photo";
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

  function uploadOne(item, guestName, caption, company) {
    var data = new FormData();
    data.append("photo", item.blob, "guest-photo.jpg");
    data.append("guestName", guestName);
    data.append("caption", caption);
    data.append("company", company);
    data.append("source", item.source || "");
    return fetch("/api/photos", {
      method: "POST",
      headers: { accept: "application/json" },
      body: data
    }).then(function (response) {
      return response.json().then(function (body) {
        return { ok: response.ok, body: body };
      }).catch(function () {
        return { ok: response.ok, body: {} };
      });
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
      if (frame) frame.removeAttribute("src");
    });
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (!pending.length) {
      setStatus("Please take a photo or choose one from your photo library.", true);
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
    setStatus(total === 1 ? "Uploading photo…" : "Uploading photos…", false);

    pending.reduce(function (chain, item, index) {
      return chain.then(function () {
        setStatus("Uploading photo " + (index + 1) + " of " + total + "…", false);
        return uploadOne(item, guestName, caption, company).then(function (result) {
          if (!result.ok || !result.body || !result.body.ok || !result.body.photo) {
            throw new Error((result.body && result.body.error) || "Could not upload that photo. Please try again.");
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
      setStatus(uploaded.length === 1 ? "Thank you. Your photo is in the gallery." : "Thank you. Your photos are in the gallery.", false);
    }).catch(function (error) {
      setStatus(error && error.message ? error.message : "Could not upload that photo. Please try again.", true);
    }).finally(function () {
      if (submit) {
        submit.disabled = false;
        submit.textContent = "Upload photos";
      }
    });
  });

  loadGallery();
})();
