// Guest repair form: repeatable issues, photo capture, compression, and submit.
(function () {
  var form = document.querySelector("[data-repair-form]");
  if (!form) return;

  var MAX_ISSUES = 10;
  var MAX_PHOTOS = 4;
  var MAX_PHOTOS_TOTAL = 10;
  var MAX_EDGE = 1600;
  var JPEG_QUALITY = 0.8;
  var issuePhotos = new WeakMap();
  var issueList = form.querySelector("[data-issue-list]");
  var addIssueButton = form.querySelector("[data-add-issue]");
  var status = form.querySelector("[data-form-status]");
  var submit = form.querySelector("button[type=submit]");
  var success = document.querySelector("[data-repair-success]");
  var again = document.querySelector("[data-repair-again]");
  var card = form.closest("[data-repair-card]") || form;
  var issueTemplate = null;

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

  function clearPhotos(issueCard) {
    photosFor(issueCard).forEach(function (photo) {
      URL.revokeObjectURL(photo.url);
    });
    issuePhotos.set(issueCard, []);
  }

  function setPhotoActionsEnabled(issueCard, enabled) {
    var photoActions = issueCard.querySelector("[data-photo-actions]");
    var cameraButton = issueCard.querySelector("[data-photo-camera]");
    var galleryButton = issueCard.querySelector("[data-photo-gallery]");
    var cameraInput = issueCard.querySelector("[data-photo-camera-input]");
    var galleryInput = issueCard.querySelector("[data-photo-gallery-input]");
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
        renderAllPhotos();
      });
      tile.appendChild(image);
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

  function addFiles(issueCard, fileList) {
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return Promise.resolve();
    var photos = photosFor(issueCard);
    var issueRoom = MAX_PHOTOS - photos.length;
    var totalRoom = MAX_PHOTOS_TOTAL - totalPhotoCount();
    var room = Math.min(issueRoom, totalRoom);
    if (room <= 0) {
      if (photos.length >= MAX_PHOTOS) setStatus("You can add up to 4 photos for each issue.", true);
      else setStatus("You can add up to 10 photos in one request.", true);
      return Promise.resolve();
    }
    if (files.length > room) {
      files = files.slice(0, room);
      if (issueRoom <= totalRoom) setStatus("You can add up to 4 photos for each issue.", true);
      else setStatus("You can add up to 10 photos in one request.", true);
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
      renderAllPhotos();
      if (status && status.textContent === "Preparing photos…") setStatus("", false);
    }).catch(function () {
      renderAllPhotos();
      setStatus("Could not use that photo. Please try another picture.", true);
    });
  }

  function bindPhotoInput(issueCard, button, input) {
    if (!button || !input) return;
    button.addEventListener("click", function () {
      var photos = photosFor(issueCard);
      if (photos.length >= MAX_PHOTOS || totalPhotoCount() >= MAX_PHOTOS_TOTAL || input.disabled) return;
      input.click();
    });
    input.addEventListener("change", function () {
      addFiles(issueCard, input.files).finally(function () {
        input.value = "";
      });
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
    bindPhotoInput(
      issueCard,
      issueCard.querySelector("[data-photo-camera]"),
      issueCard.querySelector("[data-photo-camera-input]")
    );
    bindPhotoInput(
      issueCard,
      issueCard.querySelector("[data-photo-gallery]"),
      issueCard.querySelector("[data-photo-gallery-input]")
    );
    var remove = issueCard.querySelector("[data-issue-remove]");
    if (remove) {
      remove.addEventListener("click", function () {
        if (issueCards().length < 2) return;
        clearPhotos(issueCard);
        issueCard.remove();
        renumberIssues();
        renderAllPhotos();
      });
    }
  }

  function addIssue() {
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
    issueList.appendChild(next);
    bindIssue(next);
    renumberIssues();
    renderAllPhotos();
    if (room) room.focus();
  }

  function resetIssues() {
    var cards = issueCards();
    cards.forEach(function (issueCard, index) {
      clearPhotos(issueCard);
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
    addIssueButton.addEventListener("click", addIssue);
  }
  renumberIssues();
  renderAllPhotos();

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
