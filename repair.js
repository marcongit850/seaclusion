// Guest repair form: photo capture, client-side compression, and submit.
(function () {
  var form = document.querySelector("[data-repair-form]");
  if (!form) return;

  var MAX_PHOTOS = 4;
  var MAX_EDGE = 1600;
  var JPEG_QUALITY = 0.8;
  var photos = [];
  var cameraInput = form.querySelector("[data-photo-camera-input]");
  var galleryInput = form.querySelector("[data-photo-gallery-input]");
  var grid = form.querySelector("[data-photo-grid]");
  var cameraButton = form.querySelector("[data-photo-camera]");
  var galleryButton = form.querySelector("[data-photo-gallery]");
  var photoActions = form.querySelector("[data-photo-actions]");
  var status = form.querySelector("[data-form-status]");
  var submit = form.querySelector("button[type=submit]");
  var success = document.querySelector("[data-repair-success]");
  var again = document.querySelector("[data-repair-again]");
  var card = form.closest("[data-repair-card]") || form;

  function setStatus(message, isError) {
    if (!status) return;
    status.hidden = !message;
    status.classList.toggle("is-error", Boolean(isError));
    status.textContent = message || "";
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

  function loadImage(file) {
    if (window.createImageBitmap) {
      return createImageBitmap(file).catch(function () {
        return loadImageElement(file);
      });
    }
    return loadImageElement(file);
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

  function canvasToJpeg(canvas) {
    return new Promise(function (resolve, reject) {
      if (!canvas.toBlob) {
        try {
          var dataUrl = canvas.toDataURL("image/jpeg", JPEG_QUALITY);
          var comma = dataUrl.indexOf(",");
          var binary = atob(dataUrl.slice(comma + 1));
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
      }, "image/jpeg", JPEG_QUALITY);
    });
  }

  function compressFile(file) {
    return loadImage(file).then(function (source) {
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
      return canvasToJpeg(canvas);
    });
  }

  function setPhotoActionsEnabled(enabled) {
    if (photoActions) photoActions.hidden = !enabled;
    [cameraButton, galleryButton].forEach(function (button) {
      if (!button) return;
      button.hidden = !enabled;
      button.disabled = !enabled;
    });
    [cameraInput, galleryInput].forEach(function (input) {
      if (!input) return;
      input.disabled = !enabled;
    });
  }

  function renderPhotos() {
    if (!grid) return;
    grid.querySelectorAll("[data-photo-thumb]").forEach(function (node) {
      node.remove();
    });
    photos.forEach(function (photo, index) {
      var tile = document.createElement("div");
      tile.className = "photo-thumb";
      tile.setAttribute("data-photo-thumb", "");
      var image = document.createElement("img");
      image.src = photo.url;
      image.alt = "Photo " + (index + 1);
      var remove = document.createElement("button");
      remove.type = "button";
      remove.className = "photo-remove";
      remove.setAttribute("aria-label", "Remove photo " + (index + 1));
      remove.textContent = "×";
      remove.addEventListener("click", function () {
        URL.revokeObjectURL(photo.url);
        photos.splice(index, 1);
        renderPhotos();
      });
      tile.appendChild(image);
      tile.appendChild(remove);
      grid.appendChild(tile);
    });
    setPhotoActionsEnabled(photos.length < MAX_PHOTOS);
  }

  function addFiles(fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return Promise.resolve();
    var room = MAX_PHOTOS - photos.length;
    if (room <= 0) {
      setStatus("You can add up to 4 photos.", true);
      return Promise.resolve();
    }
    if (files.length > room) {
      files = files.slice(0, room);
      setStatus("You can add up to 4 photos.", true);
    } else {
      setStatus("Preparing photos…", false);
    }
    return files.reduce(function (chain, file) {
      return chain.then(function () {
        if (!file || (file.type && file.type.indexOf("image/") !== 0 && file.type !== "")) {
          throw new Error("type");
        }
        return compressFile(file).then(function (blob) {
          photos.push({
            blob: blob,
            url: URL.createObjectURL(blob),
            type: "image/jpeg"
          });
        });
      });
    }, Promise.resolve()).then(function () {
      renderPhotos();
      if (status && status.textContent === "Preparing photos…") setStatus("", false);
    }).catch(function () {
      renderPhotos();
      setStatus("Could not use that photo. Please try another picture.", true);
    });
  }

  function bindPhotoInput(button, input) {
    if (!button || !input) return;
    button.addEventListener("click", function () {
      if (photos.length >= MAX_PHOTOS || input.disabled) return;
      input.click();
    });
    input.addEventListener("change", function () {
      addFiles(input.files).finally(function () {
        input.value = "";
      });
    });
  }

  bindPhotoInput(cameraButton, cameraInput);
  bindPhotoInput(galleryButton, galleryInput);

  function resetForm() {
    photos.forEach(function (photo) {
      URL.revokeObjectURL(photo.url);
    });
    photos = [];
    form.reset();
    renderPhotos();
    setStatus("", false);
    if (success) success.hidden = true;
    card.hidden = false;
    form.hidden = false;
  }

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

    Promise.all(photos.map(function (photo) {
      return blobToBase64(photo.blob).then(function (content) {
        return { type: photo.type, content: content };
      });
    })).then(function (encoded) {
      var data = {
        name: (form.querySelector("[name=name]") || {}).value || "",
        room: (form.querySelector("[name=room]") || {}).value || "",
        issue: (form.querySelector("[name=issue]") || {}).value || "",
        contact: (form.querySelector("[name=contact]") || {}).value || "",
        company: (form.querySelector("[name=company]") || {}).value || "",
        photos: encoded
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
        photos.forEach(function (photo) {
          URL.revokeObjectURL(photo.url);
        });
        photos = [];
        form.reset();
        renderPhotos();
        setStatus("", false);
        card.hidden = true;
        if (success) {
          success.hidden = false;
          success.focus();
        }
      } else {
        setStatus((result.body && result.body.error) || "Could not send that repair request. Please try again.", true);
      }
    }).catch(function () {
      setStatus("Could not send that repair request. Please try again.", true);
    }).finally(function () {
      if (submit) {
        submit.disabled = false;
        submit.textContent = "Send repair request";
      }
    });
  });
})();
