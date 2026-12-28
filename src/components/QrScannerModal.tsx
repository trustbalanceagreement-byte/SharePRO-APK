import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import jsQR from 'jsqr';
import { Camera, ImageUp, RefreshCw, X } from 'lucide-react';

interface QrScannerModalProps {
  open: boolean;
  onClose: () => void;
  onScan: (decodedText: string) => boolean;
}

export function QrScannerModal({ open, onClose, onScan }: QrScannerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const handledRef = useRef(false);

  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [status, setStatus] = useState<'starting' | 'scanning' | 'error'>('starting');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [canSwitchCamera, setCanSwitchCamera] = useState(false);

  const stopCamera = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const handleDecoded = useCallback(
    (rawValue: string) => {
      const trimmed = rawValue.trim();
      if (!trimmed || handledRef.current) return;
      const accepted = onScan(trimmed);
      if (accepted) {
        handledRef.current = true;
        stopCamera();
        onClose();
      } else {
        setErrorMessage('That QR code is not a valid SharePro link or transfer code.');
      }
    },
    [onClose, onScan, stopCamera]
  );

  useEffect(() => {
    if (!open) {
      stopCamera();
      return;
    }

    handledRef.current = false;
    setErrorMessage(null);
    setStatus('starting');

    let cancelled = false;

    const startScanner = async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus('error');
        setErrorMessage('Camera access is not available in this browser. Upload a QR screenshot instead.');
        return;
      }

      try {
        // Prefer rear camera on mobile, fall back to default webcam
        let stream: MediaStream;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          });
        } catch {
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }

        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;

        // Check if device exposes multiple cameras for flip button
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          setCanSwitchCamera(devices.filter((d) => d.kind === 'videoinput').length > 1);
        } catch {
          setCanSwitchCamera(false);
        }

        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();

        if (cancelled) return;
        setStatus('scanning');

        const scanLoop = () => {
          if (cancelled || handledRef.current) return;
          const v = videoRef.current;
          const canvas = canvasRef.current;
          if (v && canvas && v.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA) {
            const width = v.videoWidth;
            const height = v.videoHeight;
            if (width > 0 && height > 0) {
              // Scale down large frames for snappy decoding on mobile CPUs
              const scale = Math.min(1, 720 / Math.max(width, height));
              const targetW = Math.round(width * scale);
              const targetH = Math.round(height * scale);
              if (canvas.width !== targetW || canvas.height !== targetH) {
                canvas.width = targetW;
                canvas.height = targetH;
              }
              const ctx = canvas.getContext('2d', { willReadFrequently: true });
              if (ctx) {
                ctx.drawImage(v, 0, 0, targetW, targetH);
                const imgData = ctx.getImageData(0, 0, targetW, targetH);
                const code = jsQR(imgData.data, imgData.width, imgData.height, {
                  inversionAttempts: 'attemptBoth',
                });
                if (code?.data) {
                  handleDecoded(code.data);
                  if (handledRef.current) return;
                }
              }
            }
          }
          rafRef.current = requestAnimationFrame(scanLoop);
        };

        rafRef.current = requestAnimationFrame(scanLoop);
      } catch (err) {
        if (cancelled) return;
        setStatus('error');
        const name = err instanceof Error ? err.name : '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          setErrorMessage('Camera permission was blocked. Allow camera access or upload a QR image below.');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          setErrorMessage('No camera detected on this device. Upload a QR screenshot instead.');
        } else {
          setErrorMessage('Could not start the camera right now. Try uploading a QR image instead.');
        }
      }
    };

    void startScanner();

    return () => {
      cancelled = true;
      stopCamera();
    };
  }, [facingMode, handleDecoded, open, stopCamera]);

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose, open]);

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setErrorMessage(null);
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const scale = Math.min(1, 1200 / Math.max(img.width, img.height));
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          setErrorMessage('Could not read the selected image.');
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const code = jsQR(imgData.data, imgData.width, imgData.height, {
          inversionAttempts: 'attemptBoth',
        });
        if (code?.data) {
          handleDecoded(code.data);
        } else {
          setErrorMessage('No QR code found in that image. Try a clearer crop or screenshot.');
        }
      };
      img.onerror = () => setErrorMessage('Could not open that image file.');
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  };

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-[#0F172A]/65 backdrop-blur-sm pt-[max(3.5rem,env(safe-area-inset-top))] p-0 sm:px-4 sm:py-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-scanner-title"
      onClick={onClose}
    >
      <div
        className="sharepro-panel-enter w-full sm:max-w-md max-h-[86dvh] sm:max-h-[88dvh] overflow-y-auto rounded-t-3xl sm:rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] px-4 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] sm:p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-[#B9C4CF] sm:hidden" aria-hidden="true" />
        <div className="flex items-center justify-between gap-3 pb-3.5 border-b border-[#AEBAC5]">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[#B2D902]/25 text-[#485B00]">
              <Camera className="h-4.5 w-4.5" aria-hidden="true" />
            </div>
            <div>
              <h2 id="qr-scanner-title" className="text-base font-semibold text-[#0F172A]">
                Scan SharePro QR Code
              </h2>
              <p className="text-xs text-[#4C5B6E]">
                Point at a device QR code to connect both devices instantly
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close scanner"
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#4C5B6E] hover:bg-[#D5DCE3] hover:text-[#0F172A] transition-colors cursor-pointer"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        {/* Camera viewport */}
        <div className="relative mt-4 mx-auto aspect-square w-full max-h-[min(48dvh,340px)] max-w-[min(48dvh,340px)] sm:max-h-[340px] sm:max-w-[340px] overflow-hidden rounded-xl bg-[#0F172A]">
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            className="h-full w-full object-cover"
          />
          <canvas ref={canvasRef} className="hidden" />

          {/* Corner reticle + subtle animated laser sweep */}
          {status === 'scanning' && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-5 sm:p-8">
              <div className="relative h-[74%] w-[74%] max-h-[212px] max-w-[212px] overflow-hidden">
                <span className="absolute top-0 left-0 h-8 w-8 rounded-tl-xl border-t-4 border-l-4 border-[#B2D902]" />
                <span className="absolute top-0 right-0 h-8 w-8 rounded-tr-xl border-t-4 border-r-4 border-[#B2D902]" />
                <span className="absolute bottom-0 left-0 h-8 w-8 rounded-bl-xl border-b-4 border-l-4 border-[#B2D902]" />
                <span className="absolute bottom-0 right-0 h-8 w-8 rounded-br-xl border-b-4 border-r-4 border-[#B2D902]" />
                <span
                  aria-hidden="true"
                  className="sharepro-scan-sweep absolute top-1 inset-x-2 h-[2px] rounded-full bg-[#B2D902] shadow-[0_0_12px_rgba(178,217,2,0.85)]"
                />
              </div>
            </div>
          )}

          {status === 'starting' && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-[#0F172A]/85 text-[#F1F4F6]">
              <RefreshCw className="h-6 w-6 animate-spin text-[#B2D902]" aria-hidden="true" />
              <p className="text-sm font-medium">Opening camera...</p>
            </div>
          )}

          {status === 'error' && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#0F172A] px-6 text-center text-[#F1F4F6]">
              <Camera className="h-8 w-8 text-[#94A3B8]" aria-hidden="true" />
              <p className="text-sm font-medium">Camera unavailable</p>
              <p className="text-xs text-[#CBD5E1]">
                Use &ldquo;Upload QR Image&rdquo; below to scan from a photo or screenshot.
              </p>
            </div>
          )}
        </div>

        {errorMessage && (
          <p
            role="alert"
            className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
          >
            {errorMessage}
          </p>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={handleFileUpload}
        />

        <div className="mt-4 flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex-1 inline-flex min-h-[48px] items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-xl transition-colors cursor-pointer"
          >
            <ImageUp className="h-4 w-4" aria-hidden="true" />
            Upload QR Image
          </button>

          {canSwitchCamera && (
            <button
              type="button"
              onClick={() => setFacingMode((prev) => (prev === 'environment' ? 'user' : 'environment'))}
              aria-label="Switch camera"
              title="Switch camera"
              className="inline-flex min-h-[48px] min-w-[48px] items-center justify-center px-3 text-[#1E293B] bg-[#D5DCE3] hover:bg-[#C5CFD8] rounded-xl transition-colors cursor-pointer"
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
