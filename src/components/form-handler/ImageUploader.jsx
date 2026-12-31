import React, { useState, useCallback, useEffect } from 'react';
import * as Sentry from '@sentry/react';
import { useNotification } from '../../contexts/NotificationContext';
import { uploadImageToImgLink } from '../../utils/imageUploadUtils';
import ImagePreviewModal from '../Modals/ImagePreviewModal';
import './ImageUploader.css';

const ImageUploader = ({ images: imagesProp, onImagesChange, notes, onNotesChange, maxImages = 6, fieldName }) => {
  const [isUploading, setIsUploading] = useState(false);
  const [showGalleryModal, setShowGalleryModal] = useState(false);
  const [currentImageIndex, setCurrentImageIndex] = useState(0);
  const [manualUrl, setManualUrl] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const { showNotification } = useNotification();

  // Cleanup effect: Close gallery modal when component unmounts to prevent state leakage
  // (mount-only: fieldName is not read here, setters are stable)
  useEffect(() => {
    return () => {
      // Reset to ensure clean state for next component instance
      setShowGalleryModal(false);
      setCurrentImageIndex(0);
    };
  }, []);

  const images = React.useMemo(() => {
    const result = Array.isArray(imagesProp) ? imagesProp : (typeof imagesProp === 'string' && imagesProp.trim() ? imagesProp.split(', ').filter(Boolean) : []);

    return result;
  }, [imagesProp]);

  // Keyboard Navigation for Gallery
  useEffect(() => {
    if (!showGalleryModal) return;

    const handleKeyDown = (e) => {
        if (e.key === 'ArrowLeft') {
            setCurrentImageIndex(prev => prev === 0 ? images.length - 1 : prev - 1);
        } else if (e.key === 'ArrowRight') {
            setCurrentImageIndex(prev => prev === images.length - 1 ? 0 : prev + 1);
        }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showGalleryModal, images]);

  const showNotes = fieldName?.toLowerCase().includes('morgue') ||
                   fieldName?.toLowerCase().includes('damage') ||
                   fieldName?.toLowerCase().includes('cdna') ||
                   fieldName?.toLowerCase().includes('additional');

  const handleImageUrlAdd = useCallback((url) => {
    if (!url) return;

    if (images.length >= maxImages) {
        showNotification(`Maximum ${maxImages} images allowed.`, 'error');
        return;
    }

    if (images.includes(url)) {
        showNotification('Image already added.', 'info');
        return;
    }

    const newImages = [...images, url];
    onImagesChange(newImages);
  }, [images, maxImages, onImagesChange, showNotification]);

  const detectAndAddImageUrl = useCallback((data) => {
    const text = data.getData('text/plain')?.trim();
    const uriList = data.getData('text/uri-list');
    const html = data.getData('text/html');

    let url = uriList?.split('\n')[0].trim() || text;
    if (url && !/^http/i.test(url)) url = null;

    if (!url && html) {
        try {
            const parser = new DOMParser();
            const doc = parser.parseFromString(html, 'text/html');
            const img = doc.querySelector('img');
            if (img && img.src && /^http/i.test(img.src)) {
                url = img.src;
            }
        } catch { /* clipboard HTML parse ignored: falls back to text/uri-list URL below */ }
    }

    if (!url) return false;

    const isValid = (
        /\.(jpeg|jpg|gif|png|webp|svg|bmp|tiff|avif)(\?.*)?$/i.test(url) ||
        /imglink\.cc\//i.test(url) ||
        /puu\.sh\//i.test(url) ||
        /imgur\.com\//i.test(url) ||
        /postimg\.cc\//i.test(url) ||
        /prnt\.sc\//i.test(url) ||
        /discordapp\.com\/attachments\//i.test(url)
    );

    if (isValid) {
        handleImageUrlAdd(url);
        return true;
    }

    return false;
  }, [handleImageUrlAdd]);

  const processFiles = useCallback(async (files) => {
    if (images.length + files.length > maxImages) {
      showNotification(`Maximum ${maxImages} images allowed.`, 'error');
      return;
    }

    setIsUploading(true);
    const uploaded = [];

    for (const file of files) {
      try {
        const result = await uploadImageToImgLink(file);
        uploaded.push(result.url);
      } catch (err) {
        // Already reported once at the util layer (Sentry + Discord for
        // system errors) — keep the Sentry tag, toast the user. No
        // console.error: the interceptor would forward it a second time.
        showNotification(err.message || 'Image upload failed.', 'error');
        Sentry.captureException(err);
      }
    }

    if (uploaded.length > 0) {
      const newImages = [...images, ...uploaded];
      onImagesChange(newImages);
    }
    setIsUploading(false);
  }, [images, maxImages, onImagesChange, showNotification]);

  const handleFileUpload = (event) => {
    const files = Array.from(event.target.files);
    processFiles(files);
  };

  const handleManualUrlAdd = () => {
    if (!manualUrl.trim()) return;

    if (!manualUrl.startsWith('http')) {
        showNotification('Please enter a valid URL', 'error');
        return;
    }

    handleImageUrlAdd(manualUrl.trim());
    setManualUrl('');
  };

  const handleRemove = (index) => {
    const newImages = images.filter((_, i) => i !== index);
    onImagesChange(newImages.length > 0 ? newImages : []);
  };

  const handlePaste = useCallback(async (event) => {
    if (detectAndAddImageUrl(event.clipboardData)) {
        event.preventDefault();
        return;
    }

    const items = event.clipboardData?.items;
    if (!items) return;

    const imageFile = [...items].find(item => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile();
    if (!imageFile) return;

    event.preventDefault();
    processFiles([imageFile]);
  }, [detectAndAddImageUrl, processFiles]);

  // Drag and Drop Handlers
  const handleDragEnter = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragging) setIsDragging(true);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);

    if (detectAndAddImageUrl(e.dataTransfer)) {
        return;
    }

    const files = Array.from(e.dataTransfer.files);
    if (files && files.length > 0) {
        processFiles(files);
    }
  };

  // VALIDATION: Ensure currentImageIndex is never out of bounds
  const safeImageIndex = images.length > 0 ? Math.min(currentImageIndex, images.length - 1) : 0;

  return (
    <div
        className={`image-uploader-container${isDragging ? ' is-dragging' : ''}`}
        onPaste={handlePaste}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
    >
      {(images.length > 0 || isUploading) && (
        <div className="image-previews">
          {images.map((url, i) => (
            <div
                key={i}
                className="image-tile"
                onClick={(e) => {
                    if (!e.target.closest('button')) {
                        setCurrentImageIndex(i);
                        setShowGalleryModal(true);
                    }
                }}
            >
              <img src={url} alt={`Preview ${i + 1}`} />
              <button
                  type="button"
                  className="image-tile-remove"
                  title="Remove image"
                  aria-label={`Remove image ${i + 1}`}
                  onClick={(e) => { e.stopPropagation(); handleRemove(i); }}
              >
                  <i className="fas fa-times" />
              </button>
              <button
                  type="button"
                  className="image-tile-copy"
                  title="Copy image URL"
                  aria-label={`Copy URL for image ${i + 1}`}
                  onClick={(e) => {
                      e.stopPropagation();
                      navigator.clipboard.writeText(url);
                      showNotification('URL copied!', 'success');
                  }}
              >
                  <i className="fas fa-link" />
              </button>
            </div>
          ))}
          {isUploading && (
            <div className="image-tile image-tile-uploading">
              <i className="fas fa-spinner fa-spin" />
              <span>Uploading…</span>
            </div>
          )}
        </div>
      )}

      {images.length < maxImages && !isUploading && (
        <div className="image-add-bar">
          <label className="image-add-drop">
            <input type="file" multiple accept="image/*" onChange={handleFileUpload} />
            <i className="fas fa-cloud-arrow-up" aria-hidden="true" />
            <span>{isDragging ? 'Drop to upload' : 'Upload'}</span>
            <span className="image-add-hint">click · drop · paste (Ctrl+V)</span>
          </label>
          <div className="image-add-url">
            <input
                type="text"
                placeholder="or paste image URL…"
                aria-label="Add image by URL"
                value={manualUrl}
                onChange={(e) => setManualUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleManualUrlAdd(); } }}
            />
            <button
                type="button"
                className="image-add-url-btn"
                onClick={handleManualUrlAdd}
                disabled={!manualUrl.trim()}
            >
                Add
            </button>
          </div>
          {images.length > 0 && <span className="image-count">{images.length}/{maxImages}</span>}
        </div>
      )}

      {showNotes && (
        <div className="image-notes">
          <label htmlFor={`${fieldName || 'image'}_notes`}>CDAMAGES description (if no screenshot)</label>
          <textarea
            id={`${fieldName || 'image'}_notes`}
            rows={2}
            value={notes || ''}
            onPaste={e => e.stopPropagation()}
            onChange={(e) => onNotesChange?.(e.target.value)}
            placeholder="Required if you forgot to screenshot the damages."
          />
        </div>
      )}

      {/* Shared Image Preview Modal */}
      <ImagePreviewModal
        isOpen={showGalleryModal}
        onClose={() => {
          setShowGalleryModal(false);
        }}
        images={images}
        currentIndex={safeImageIndex}
        onIndexChange={(newIndex) => {
          setCurrentImageIndex(newIndex);
        }}
      />
    </div>
  );
};

export default ImageUploader;
