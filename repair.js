// Guest repair form: repeatable issues, photo capture, compression, and submit.
(function () {
  var form = document.querySelector("[data-repair-form]");
  if (!form) return;

  var MAX_ISSUES = 10;
  var MAX_PHOTOS = 4;
  var MAX_PHOTOS_TOTAL = 10;
  var MAX_EDGE = 1600;
  var JPEG_QUALITY = 0.8;
  var MAX_PHOTO_BYTES = 1500000;
  var DRAFT_KEY = "seaclusion-repair-draft";
  var PHOTO_DB = "seaclusion-repair";
  var PHOTO_STORE = "photos";
  var PHOTO_RECORD = "draft";
  var issuePhotos = new WeakMap();
  var issueList = form.querySelector("[data-issue-list]");
  var addIssueButton = form.querySelector("[data-add-issue]");
  var status = form.querySelector("[data-form-status]");
  var submit = form.querySelector("button[type=submit]");
  var success = document.querySelector("[data-repair-success]");
  var again = document.querySelector("[data-repair-again]");
  var card = form.closest("[data-repair-card]") || form;
  var issueTemplate = null;
  var restoring = false;
  var persistPhotosTimer = 0;

  function setStatus(message, isError) {
    if (!status) return;
    status.hidden = !message;
    status.classList.toggle("is-error", Boolean(isError));
    status.textContent = message || "";
  }

  function setPhotoStatus(issueCard, message) {
    var node = issueCard.querySelector("[data-photo-status]");
    if (!node) return;
    node.hidden = !message;
    node.textContent = message || "";
  }

  function setPhotoError(issueCard, message) {
    var node = issueCard.querySelector("[data-photo-error]");
    if (!node) return;
    node.hidden = !message;
    node.textContent = message || "";
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        var result = String(reader.result || "");
        var comma = result.indexOf(",");
        resolve(comma >= 0 ? result.slice(comma + 1) : result);
      };
      reader.onerror = function () {
        reject(new Error("read"));
      };
      reader.readAsDataURL(blob);
    });
  }

  function blobToDataUrl(blob) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(String(reader.result || ""));
      };
      reader.onerror = function () {
        reject(new Error("read"));
      };
      reader.readAsDataURL(blob);
    });
  }

  function dataUrlToBlob(dataUrl, type) {
    var comma = String(dataUrl || "").indexOf(",");
    var raw = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
    var binary = atob(raw);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: type || "image/jpeg" });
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
    var large = file && file.size > MAX_PHOTO_BYTES;
    if (window.createImageBitmap) {
      var oriented = { imageOrientation: "from-image" };
      var resized = large
        ? { imageOrientation: "from-image", resizeWidth: MAX_EDGE, resizeQuality: "high" }
        : oriented;
      return createImageBitmap(file, resized).catch(function () {
        return createImageBitmap(file, oriented).catch(function () {
          return createImageBitmap(file).catch(function () {
            return loadImageElement(file);
          });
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
          resolve(dataUrlToBlob(dataUrl, "image/jpeg"));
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

  function sniffType(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return "image/jpeg";
    }
    if (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    ) {
      return "image/png";
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      return "image/webp";
    }
    return "";
  }

  function readFileBytes(file) {
    if (file.arrayBuffer) return file.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(reader.result);
      };
      reader.onerror = function () {
        reject(new Error("read"));
      };
      reader.readAsArrayBuffer(file);
    });
  }

  function fallbackOriginal(file) {
    return readFileBytes(file).then(function (buffer) {
      var bytes = new Uint8Array(buffer);
      var type = sniffType(bytes);
      if (!type) throw new Error("type");
      if (bytes.length > MAX_PHOTO_BYTES) throw new Error("size");
      return new Blob([bytes], { type: type });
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
        if (blob.size <= MAX_PHOTO_BYTES) return blob;
        return canvasToJpeg(canvas, 0.62);
      }).then(function (blob) {
        canvas.width = 0;
        canvas.height = 0;
        if (!blob || blob.size > MAX_PHOTO_BYTES) throw new Error("size");
        return blob;
      });
    }).catch(function () {
      return fallbackOriginal(file);
    });
  }

  function issueCards() {
    return Array.prototype.slice.call(form.querySelectorAll("[data-issue-card]"));
  }

  function photosFor(issueCard) {
    var photos = issuePhotos.get(issueCard);
    if (!photos) {
      photos = [];
      issuePhotos.set(issueCard, photos);
    }
    return photos;
  }

  function totalPhotoCount() {
    return issueCards().reduce(function (sum, issueCard) {
      return sum + photosFor(issueCard).length;
    }, 0);
  }

  function photoPreviewUrl(photo) {
    return photo.url || photo.dataUrl || "";
  }

  function clearPhotos(issueCard) {
    photosFor(issueCard).forEach(function (photo) {
      if (photo.url) URL.revokeObjectURL(photo.url);
    });
    issuePhotos.set(issueCard, []);
  }

  function setPhotoActionsEnabled(issueCard, enabled) {
    var photoActions = issueCard.querySelector("[data-photo-actions]");
    var cameraLabel = issueCard.querySelector("[data-photo-camera]");
    var galleryLabel = issueCard.querySelector("[data-photo-gallery]");
    var cameraInput = issueCard.querySelector("[data-photo-camera-input]");
    var galleryInput = issueCard.querySelector("[data-photo-gallery-input]");
    if (photoActions) photoActions.hidden = !enabled;
    [cameraLabel, galleryLabel].forEach(function (label) {
      if (!label) return;
      label.hidden = !enabled;
      label.classList.toggle("is-disabled", !enabled);
    });
    [cameraInput, galleryInput].forEach(function (input) {
      if (!input) return;
      input.disabled = !enabled;
    });
  }

  function renderPhotos(issueCard) {
    var grid = issueCard.querySelector("[data-photo-grid]");
    if (!grid) return;
    var photos = photosFor(issueCard);
    grid.querySelectorAll("[data-photo-thumb]").forEach(function (node) {
      node.remove();
    });
    photos.forEach(function (photo, index) {
      var tile = document.createElement("div");
      tile.className = "photo-thumb";
      tile.setAttribute("data-photo-thumb", "");
      var image = document.createElement("img");
      image.alt = "Attached photo " + (index + 1);
      image.src = photoPreviewUrl(photo);
      image.addEventListener("error", function () {
        if (photo.dataUrl && image.src !== photo.dataUrl) {
          image.src = photo.dataUrl;
        }
      });
      var attached = document.createElement("span");
      attached.className = "photo-attached";
      attached.textContent = "Attached";
      var remove = document.createElement("button");
      remove.type = "button";
      remove.className = "photo-remove";
      remove.setAttribute("aria-label", "Remove photo " + (index + 1));
      remove.textContent = "×";
      remove.addEventListener("click", function () {
        if (photo.url) URL.revokeObjectURL(photo.url);
        photos.splice(index, 1);
        renderAllPhotos();
        saveDraft();
      });
      tile.appendChild(image);
      tile.appendChild(attached);
      tile.appendChild(remove);
      grid.appendChild(tile);
    });
  }

  function renderAllPhotos() {
    var total = totalPhotoCount();
    issueCards().forEach(function (issueCard) {
      renderPhotos(issueCard);
      var photos = photosFor(issueCard);
      setPhotoActionsEnabled(issueCard, photos.length < MAX_PHOTOS && total < MAX_PHOTOS_TOTAL);
    });
  }

  function attachBlob(issueCard, blob, type) {
    var photos = photosFor(issueCard);
    return blobToDataUrl(blob).then(function (dataUrl) {
      var url = "";
      try {
        url = URL.createObjectURL(blob);
      } catch (error) {
        url = "";
      }
      photos.push({
        blob: blob,
        url: url,
        dataUrl: dataUrl,
        type: type || blob.type || "image/jpeg"
      });
    });
  }

  function addFiles(issueCard, fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return Promise.resolve();
    var photos = photosFor(issueCard);
    var issueRoom = MAX_PHOTOS - photos.length;
    var totalRoom = MAX_PHOTOS_TOTAL - totalPhotoCount();
    var room = Math.min(issueRoom, totalRoom);
    setPhotoError(issueCard, "");
    if (room <= 0) {
      if (photos.length >= MAX_PHOTOS) setPhotoError(issueCard, "You can add up to 4 photos for each issue.");
      else setPhotoError(issueCard, "You can add up to 10 photos in one request.");
      return Promise.resolve();
    }
    if (files.length > room) {
      files = files.slice(0, room);
      if (issueRoom <= totalRoom) setPhotoError(issueCard, "You can add up to 4 photos for each issue.");
      else setPhotoError(issueCard, "You can add up to 10 photos in one request.");
    }
    setPhotoStatus(issueCard, files.length === 1 ? "Preparing photo…" : "Preparing photos…");
    setStatus(files.length === 1 ? "Preparing photo…" : "Preparing photos…", false);
    return files.reduce(function (chain, file) {
      return chain.then(function () {
        if (!file) throw new Error("file");
        if (file.type && file.type.indexOf("image/") !== 0) throw new Error("type");
        return compressFile(file).then(function (blob) {
          return attachBlob(issueCard, blob, blob.type || "image/jpeg");
        });
      });
    }, Promise.resolve()).then(function () {
      renderAllPhotos();
      setPhotoStatus(issueCard, "");
      if (status && /^Preparing photos?…$/.test(status.textContent || "")) setStatus("", false);
      saveDraft();
      return persistPhotos();
    }).catch(function () {
      renderAllPhotos();
      setPhotoStatus(issueCard, "");
      setPhotoError(issueCard, "Could not attach that photo. Please try another picture.");
      setStatus("Could not attach that photo. Please try another picture.", true);
      saveDraft();
    });
  }

  function bindPhotoInput(issueCard, input) {
    if (!input) return;
    input.addEventListener("change", function () {
      var files = Array.prototype.slice.call(input.files || []);
      addFiles(issueCard, files).then(function () {
        input.value = "";
      }, function () {
        input.value = "";
      });
    });
  }

  function storageGet(store, key) {
    try {
      return store.getItem(key);
    } catch (error) {
      return null;
    }
  }

  function storageSet(store, key, value) {
    try {
      store.setItem(key, value);
    } catch (error) {
      return false;
    }
    return true;
  }

  function storageRemove(store, key) {
    try {
      store.removeItem(key);
    } catch (error) {
      return;
    }
  }

  function readDraft() {
    var raw = storageGet(window.sessionStorage, DRAFT_KEY) || storageGet(window.localStorage, DRAFT_KEY);
    if (!raw) return null;
    try {
      var draft = JSON.parse(raw);
      if (!draft || typeof draft !== "object") return null;
      return draft;
    } catch (error) {
      return null;
    }
  }

  function collectDraft() {
    return {
      name: ((form.querySelector("[name=name]") || {}).value || ""),
      contact: ((form.querySelector("[name=contact]") || {}).value || ""),
      issues: issueCards().map(function (issueCard) {
        return {
          room: ((issueCard.querySelector("[data-issue-room]") || {}).value || ""),
          issue: ((issueCard.querySelector("[data-issue-text]") || {}).value || "")
        };
      })
    };
  }

  function draftHasContent(draft) {
    if (!draft) return false;
    if (String(draft.name || "").trim() || String(draft.contact || "").trim()) return true;
    return (draft.issues || []).some(function (item) {
      return String((item && item.room) || "").trim() || String((item && item.issue) || "").trim();
    });
  }

  function saveDraft() {
    if (restoring) return;
    var draft = collectDraft();
    var raw = JSON.stringify(draft);
    storageSet(window.sessionStorage, DRAFT_KEY, raw);
    storageSet(window.localStorage, DRAFT_KEY, raw);
    schedulePhotoPersist();
  }

  function clearDraftStorage() {
    storageRemove(window.sessionStorage, DRAFT_KEY);
    storageRemove(window.localStorage, DRAFT_KEY);
  }

  function openPhotoDb() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) {
        reject(new Error("idb"));
        return;
      }
      var request = indexedDB.open(PHOTO_DB, 1);
      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db.objectStoreNames.contains(PHOTO_STORE)) db.createObjectStore(PHOTO_STORE);
      };
      request.onsuccess = function () {
        resolve(request.result);
      };
      request.onerror = function () {
        reject(request.error || new Error("idb"));
      };
    });
  }

  function idbRequest(mode, handler) {
    return openPhotoDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(PHOTO_STORE, mode);
        var store = tx.objectStore(PHOTO_STORE);
        var request = handler(store);
        tx.oncomplete = function () {
          db.close();
          resolve(request && "result" in request ? request.result : undefined);
        };
        tx.onerror = function () {
          db.close();
          reject(tx.error || new Error("idb"));
        };
      });
    });
  }

  function persistPhotos() {
    var payload = issueCards().map(function (issueCard) {
      return photosFor(issueCard).map(function (photo) {
        return {
          type: photo.type || "image/jpeg",
          dataUrl: photo.dataUrl || ""
        };
      });
    });
    return idbRequest("readwrite", function (store) {
      return store.put(payload, PHOTO_RECORD);
    }).catch(function () {
      try {
        storageSet(window.sessionStorage, DRAFT_KEY + "-photos", JSON.stringify(payload));
      } catch (error) {
        return;
      }
    });
  }

  function schedulePhotoPersist() {
    if (persistPhotosTimer) window.clearTimeout(persistPhotosTimer);
    persistPhotosTimer = window.setTimeout(function () {
      persistPhotosTimer = 0;
      persistPhotos();
    }, 40);
  }

  function readStoredPhotos() {
    return idbRequest("readonly", function (store) {
      return store.get(PHOTO_RECORD);
    }).catch(function () {
      return null;
    }).then(function (payload) {
      if (payload) return payload;
      var raw = storageGet(window.sessionStorage, DRAFT_KEY + "-photos");
      if (!raw) return [];
      try {
        return JSON.parse(raw);
      } catch (error) {
        return [];
      }
    });
  }

  function clearStoredPhotos() {
    storageRemove(window.sessionStorage, DRAFT_KEY + "-photos");
    return idbRequest("readwrite", function (store) {
      return store.delete(PHOTO_RECORD);
    }).catch(function () {
      return;
    });
  }

  function restorePhotos(stored) {
    var cards = issueCards();
    (stored || []).forEach(function (photos, index) {
      var issueCard = cards[index];
      if (!issueCard || !Array.isArray(photos)) return;
      photos.forEach(function (item) {
        if (!item || !item.dataUrl) return;
        try {
          var blob = dataUrlToBlob(item.dataUrl, item.type || "image/jpeg");
          var url = "";
          try {
            url = URL.createObjectURL(blob);
          } catch (error) {
            url = "";
          }
          photosFor(issueCard).push({
            blob: blob,
            url: url,
            dataUrl: item.dataUrl,
            type: item.type || "image/jpeg"
          });
        } catch (error) {
          return;
        }
      });
    });
    renderAllPhotos();
  }

  function restoreDraft() {
    var draft = readDraft();
    restoring = true;
    if (draftHasContent(draft)) {
      var name = form.querySelector("[name=name]");
      var contact = form.querySelector("[name=contact]");
      if (name && !String(name.value || "").trim()) name.value = draft.name || "";
      if (contact && !String(contact.value || "").trim()) contact.value = draft.contact || "";
      var issues = Array.isArray(draft.issues) && draft.issues.length ? draft.issues : [{ room: "", issue: "" }];
      issues.forEach(function (item, index) {
        if (index > 0) addIssue(true);
        var issueCard = issueCards()[index];
        if (!issueCard) return;
        var room = issueCard.querySelector("[data-issue-room]");
        var text = issueCard.querySelector("[data-issue-text]");
        if (room && !String(room.value || "").trim()) room.value = (item && item.room) || "";
        if (text && !String(text.value || "").trim()) text.value = (item && item.issue) || "";
      });
    }
    return readStoredPhotos().then(function (stored) {
      restorePhotos(stored);
      restoring = false;
    }).catch(function () {
      restoring = false;
    });
  }

  function renumberIssues() {
    var cards = issueCards();
    cards.forEach(function (issueCard, index) {
      var title = issueCard.querySelector("[data-issue-title]");
      var remove = issueCard.querySelector("[data-issue-remove]");
      if (title) title.textContent = "Issue " + (index + 1);
      if (remove) remove.hidden = index === 0;
    });
    if (addIssueButton) {
      addIssueButton.hidden = cards.length >= MAX_ISSUES;
      addIssueButton.disabled = cards.length >= MAX_ISSUES;
    }
  }

  function bindIssue(issueCard) {
    if (issueCard.getAttribute("data-issue-bound") === "true") return;
    issueCard.setAttribute("data-issue-bound", "true");
    photosFor(issueCard);
    bindPhotoInput(issueCard, issueCard.querySelector("[data-photo-camera-input]"));
    bindPhotoInput(issueCard, issueCard.querySelector("[data-photo-gallery-input]"));
    var room = issueCard.querySelector("[data-issue-room]");
    var text = issueCard.querySelector("[data-issue-text]");
    [room, text].forEach(function (field) {
      if (!field) return;
      field.addEventListener("input", saveDraft);
      field.addEventListener("change", saveDraft);
    });
    var remove = issueCard.querySelector("[data-issue-remove]");
    if (remove) {
      remove.addEventListener("click", function () {
        if (issueCards().length < 2) return;
        clearPhotos(issueCard);
        issueCard.remove();
        renumberIssues();
        renderAllPhotos();
        saveDraft();
      });
    }
  }

  function addIssue(skipFocus) {
    if (!issueList || !issueTemplate) return;
    if (issueCards().length >= MAX_ISSUES) {
      setStatus("You can add up to 10 rooms or issues.", true);
      return;
    }
    var next = issueTemplate.cloneNode(true);
    next.removeAttribute("data-issue-bound");
    var room = next.querySelector("[data-issue-room]");
    var text = next.querySelector("[data-issue-text]");
    if (room) {
      room.value = "";
      room.removeAttribute("name");
    }
    if (text) {
      text.value = "";
      text.removeAttribute("name");
    }
    setPhotoStatus(next, "");
    setPhotoError(next, "");
    issueList.appendChild(next);
    bindIssue(next);
    renumberIssues();
    renderAllPhotos();
    if (!skipFocus && room) room.focus();
    saveDraft();
  }

  function resetIssues() {
    var cards = issueCards();
    cards.forEach(function (issueCard, index) {
      clearPhotos(issueCard);
      setPhotoStatus(issueCard, "");
      setPhotoError(issueCard, "");
      if (index > 0) issueCard.remove();
    });
    var first = issueCards()[0];
    if (first) {
      var room = first.querySelector("[data-issue-room]");
      var text = first.querySelector("[data-issue-text]");
      if (room) {
        room.value = "";
        room.setAttribute("name", "room");
      }
      if (text) {
        text.value = "";
        text.setAttribute("name", "issue");
      }
    }
    renumberIssues();
    renderAllPhotos();
  }

  function resetForm() {
    form.reset();
    resetIssues();
    setStatus("", false);
    if (success) success.hidden = true;
    card.hidden = false;
    form.hidden = false;
  }

  var firstCard = issueCards()[0];
  if (firstCard) {
    issueTemplate = firstCard.cloneNode(true);
    bindIssue(firstCard);
  }
  if (addIssueButton) {
    addIssueButton.addEventListener("click", function () {
      addIssue(false);
    });
  }
  ["input", "change"].forEach(function (eventName) {
    form.addEventListener(eventName, function (event) {
      var target = event.target;
      if (!target) return;
      if (target.name === "name" || target.name === "contact") saveDraft();
    });
  });
  window.addEventListener("pagehide", saveDraft);
  window.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") saveDraft();
  });
  renumberIssues();
  renderAllPhotos();
  restoreDraft();

  if (again) {
    again.addEventListener("click", function () {
      resetForm();
      var name = form.querySelector("#repair-name");
      if (name) name.focus();
    });
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (submit) {
      submit.disabled = true;
      submit.textContent = "Sending…";
    }
    setStatus("Sending…", false);

    var cards = issueCards();
    Promise.all(cards.map(function (issueCard) {
      return Promise.all(photosFor(issueCard).map(function (photo) {
        return blobToBase64(photo.blob).then(function (content) {
          return { type: photo.type, content: content };
        });
      })).then(function (encoded) {
        return {
          room: ((issueCard.querySelector("[data-issue-room]") || {}).value || "").trim(),
          issue: ((issueCard.querySelector("[data-issue-text]") || {}).value || "").trim(),
          photos: encoded
        };
      });
    })).then(function (issues) {
      var data = {
        name: (form.querySelector("[name=name]") || {}).value || "",
        contact: (form.querySelector("[name=contact]") || {}).value || "",
        company: (form.querySelector("[name=company]") || {}).value || "",
        issues: issues
      };
      return fetch("/api/repair", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json"
        },
        body: JSON.stringify(data)
      }).then(function (response) {
        return response.json().then(function (body) {
          return { ok: response.ok, body: body };
        }).catch(function () {
          return { ok: response.ok, body: {} };
        });
      });
    }).then(function (result) {
      if (result.ok && result.body && result.body.ok) {
        resetIssues();
        form.reset();
        clearDraftStorage();
        clearStoredPhotos();
        setStatus("", false);
        card.hidden = true;
        if (success) {
          success.hidden = false;
          success.focus();
        }
      } else {
        setStatus((result.body && result.body.error) || "Could not send that repair request. Please try again.", true);
        saveDraft();
      }
    }).catch(function () {
      setStatus("Could not send that repair request. Please try again.", true);
      saveDraft();
    }).finally(function () {
      if (submit) {
        submit.disabled = false;
        submit.textContent = "Send repair request";
      }
    });
  });
})();
