import { useEffect, useRef, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  CheckCircle2,
  ChevronDown,
  Download,
  Eye,
  EyeOff,
  Globe,
  HardDriveDownload,
  Laptop,
  Lock,
  QrCode,
  RefreshCw,
  ScanLine,
  Smartphone,
  Wifi,
  X,
} from 'lucide-react';
import type {
  NetworkRouteKind,
  PairedDevice,
  PairedPresence,
  ReceivedFileBlob,
  ReceiverStatus,
  TransferManifest,
  TransferMetrics,
  TransportMode,
} from '../types/share';
import {
  formatBytes,
  formatEta,
  formatRoomCode,
  formatSpeed,
  normalizeRoomCode,
  sanitizeFilename,
} from '../lib/format';
import { formatShortSha256 } from '../lib/streamingSha256';
import { supportsFileSystemSave } from '../lib/transferEngine';
import { FileTypeIcon } from './FileTypeIcon';
import { QrScannerModal } from './QrScannerModal';

interface ReceivePanelProps {
  codeInput: string;
  keyInput: string;
  onChangeCodeInput: (val: string) => void;
  onChangeKeyInput: (val: string) => void;
  status: ReceiverStatus;
  errorMessage: string | null;
  activeRoomCode: string | null;
  manifest: TransferManifest | null;
  transportMode: TransportMode;
  routeKind?: NetworkRouteKind;
  activeChannels?: number;
  wakeLockActive?: boolean;
  metrics: TransferMetrics;
  receivedBlobs: ReceivedFileBlob[];
  streamToDiskEnabled: boolean;
  onToggleStreamToDisk: (enabled: boolean) => void;
  onConnect: () => void;
  onSubmitPassphrase: (passphrase: string) => void;
  onStartDownload: () => void;
  onDisconnect: () => void;
  onSaveBlob: (item: ReceivedFileBlob) => void;
  pairQrStatus: 'idle' | 'generating' | 'waiting' | 'error';
  pairQrCode: string | null;
  pairQrUrl: string | null;
  pairQrError: string | null;
  myDeviceName: string;
  onGeneratePairQr: () => void;
  onStopPairQr: () => void;
  onScannedQr: (decodedText: string) => boolean;
  pairedDevice: PairedDevice | null;
  pairedPresence: PairedPresence;
}

export function ReceivePanel({
  codeInput,
  keyInput,
  onChangeCodeInput,
  onChangeKeyInput,
  status,
  errorMessage,
  activeRoomCode,
  manifest,
  transportMode,
  routeKind = 'unknown',
  activeChannels = 0,
  wakeLockActive = false,
  metrics,
  receivedBlobs,
  streamToDiskEnabled,
  onToggleStreamToDisk,
  onConnect,
  onSubmitPassphrase,
  onStartDownload,
  onDisconnect,
  onSaveBlob,
  pairQrStatus,
  pairQrCode,
  pairQrUrl,
  pairQrError,
  myDeviceName,
  onGeneratePairQr,
  onStopPairQr,
  onScannedQr,
  pairedDevice,
  pairedPresence,
}: ReceivePanelProps) {
  const [passphraseInput, setPassphraseInput] = useState('');
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [showCodeSection, setShowCodeSection] = useState(false);
  const [showKeyField, setShowKeyField] = useState(false);
  const [scannerOpen, setScannerOpen] = useState(false);
  const [autoResetSeconds, setAutoResetSeconds] = useState<number | null>(null);
  const onDisconnectRef = useRef(onDisconnect);
  onDisconnectRef.current = onDisconnect;

  // Automatically return to clean ready state 3s after download completes
  useEffect(() => {
    if (status !== 'completed') {
      setAutoResetSeconds(null);
      return;
    }
    setAutoResetSeconds(3);
    const interval = window.setInterval(() => {
      setAutoResetSeconds((prev) => {
        if (prev === null) return null;
        return prev <= 1 ? 0 : prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [status]);

  useEffect(() => {
    if (autoResetSeconds === 0) {
      setAutoResetSeconds(null);
      onDisconnectRef.current();
    }
  }, [autoResetSeconds]);

  const canStreamToDisk = supportsFileSystemSave();
  const progressRatio =
    metrics.totalBytes > 0 ? Math.min(1, metrics.bytesTransferred / metrics.totalBytes) : 0;
  const progressPercent = Math.round(progressRatio * 100);
  const isIdleOrError = status === 'idle' || status === 'error';
  const PairedIcon = pairedDevice?.remoteType === 'mobile' ? Smartphone : Laptop;

  const handleSubmitCode = (e: React.FormEvent) => {
    e.preventDefault();
    onConnect();
  };

  const handlePassphraseSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!passphraseInput.trim()) return;
    onSubmitPassphrase(passphraseInput);
  };

  const isLanRoute = transportMode === 'p2p' && routeKind === 'lan';
  const isWanRoute = transportMode === 'p2p' && routeKind !== 'lan';
  const turboSuffix =
    transportMode === 'p2p' && activeChannels > 1 ? ` · ${activeChannels}x Turbo` : '';

  const transportLabel = isLanRoute
    ? `LAN Wi-Fi · Direct${turboSuffix}`
    : isWanRoute
      ? `Internet P2P · Direct${turboSuffix}`
      : transportMode === 'relay'
        ? 'Encrypted Relay'
        : 'Connecting devices...';

  return (
    <section className="sharepro-panel-enter mx-auto max-w-xl">
      <div className="rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] p-4 sm:p-8 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
        {isIdleOrError && (pairQrStatus === 'generating' || pairQrStatus === 'waiting') ? (
          /* Clean persistent pairing QR stage */
          <div className="sharepro-qr-reveal flex flex-col items-center text-center">
            <h1 className="text-lg font-semibold text-[#0F172A]">Pair with {myDeviceName}</h1>
            <p className="mt-1 text-sm text-[#4C5B6E] max-w-sm">
              Scan once from your other device — both connect instantly for automatic two-way sharing.
            </p>

            <div className="mt-5 w-full max-w-[244px] aspect-square flex items-center justify-center rounded-xl bg-white p-3.5 sm:p-4 border border-[#AEBAC5] shadow-sm">
              {pairQrStatus === 'generating' || !pairQrUrl ? (
                <div className="flex flex-col items-center justify-center gap-3 text-sm text-[#4C5B6E]">
                  <RefreshCw className="h-6 w-6 animate-spin text-[#3F5200]" aria-hidden="true" />
                  <span>Preparing pairing QR...</span>
                </div>
              ) : (
                <QRCodeSVG
                  key={pairQrCode || pairQrUrl}
                  value={pairQrUrl}
                  size={220}
                  level="M"
                  bgColor="#FFFFFF"
                  fgColor="#0F172A"
                  className="w-full h-full max-w-[216px]"
                  title="Scan to pair devices permanently"
                />
              )}
            </div>

            {pairQrCode && (
              <p className="mt-4 font-mono text-2xl font-bold tracking-[0.14em] tabular-nums text-[#0F172A]">
                {formatRoomCode(pairQrCode)}
              </p>
            )}

            <button
              type="button"
              onClick={onStopPairQr}
              className="mt-5 inline-flex min-h-[42px] items-center justify-center gap-1.5 px-5 py-2 text-sm font-medium text-[#1E293B] bg-[#D5DCE3] hover:bg-[#C5CFD8] rounded-xl transition-colors cursor-pointer"
            >
              <X className="h-4 w-4" aria-hidden="true" />
              Close
            </button>
          </div>
        ) : isIdleOrError ? (
          /* Clean primary Receive / Pair hub */
          <div className="flex flex-col items-center text-center">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#B2D902]/25 text-[#3F5200]">
              {pairedDevice ? (
                <PairedIcon className="h-7 w-7" aria-hidden="true" />
              ) : (
                <QrCode className="h-7 w-7" aria-hidden="true" />
              )}
            </div>

            <h1 className="mt-4 text-xl font-semibold tracking-tight text-[#0F172A]">
              {pairedDevice
                ? pairedPresence === 'online'
                  ? `Ready to receive from ${pairedDevice.remoteName}`
                  : `Paired with ${pairedDevice.remoteName}`
                : 'Pair & Receive'}
            </h1>

            <p className="mt-1.5 text-sm leading-relaxed text-[#4C5B6E] max-w-sm">
              {pairedDevice
                ? pairedPresence === 'online'
                  ? 'Send any file from your paired device — it arrives and downloads here automatically.'
                  : `Open SharePro on ${pairedDevice.remoteName} to reconnect automatically for instant downloads.`
                : 'Scan a QR code once to link phone and laptop permanently. No need to re-scan next time.'}
            </p>

            {(pairQrError || errorMessage) && (
              <p className="mt-4 text-sm text-red-700" role="alert">
                {pairQrError || errorMessage}
              </p>
            )}

            <div className="mt-6 flex w-full max-w-[280px] flex-col gap-2.5">
              <button
                type="button"
                onClick={() => setScannerOpen(true)}
                className="inline-flex w-full min-h-[48px] items-center justify-center gap-2 px-5 py-3 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] active:scale-[0.98] rounded-xl transition-all cursor-pointer"
              >
                <ScanLine className="h-4 w-4" aria-hidden="true" />
                {pairedDevice ? 'Scan QR Code' : 'Scan QR to Connect'}
              </button>

              {!pairedDevice && (
                <button
                  type="button"
                  onClick={onGeneratePairQr}
                  className="inline-flex w-full min-h-[46px] items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#D5DCE3] hover:bg-[#C5CFD8] active:scale-[0.98] rounded-xl transition-all cursor-pointer"
                >
                  <QrCode className="h-4 w-4" aria-hidden="true" />
                  Show My Pairing QR
                </button>
              )}
            </div>

            {/* Quiet collapsible manual code row (no competing card box) */}
            <div className="mt-6 pt-4 border-t border-[#D6DFE6] w-full">
              <button
                type="button"
                onClick={() => setShowCodeSection((prev) => !prev)}
                className="inline-flex min-h-[44px] items-center gap-1.5 px-2 text-xs sm:text-sm font-medium text-[#4C5B6E] hover:text-[#0F172A] transition-colors cursor-pointer"
              >
                Have a 6-character transfer code?
                <ChevronDown
                  className={`h-4 w-4 transition-transform duration-200 ${
                    showCodeSection ? 'rotate-180' : ''
                  }`}
                  aria-hidden="true"
                />
              </button>

              {showCodeSection && (
                <form
                  onSubmit={handleSubmitCode}
                  className="sharepro-panel-enter mt-3 space-y-3 text-left"
                >
                  <input
                    id="receive-code-input"
                    type="text"
                    value={codeInput}
                    onChange={(e) => onChangeCodeInput(e.target.value)}
                    placeholder="e.g. K7M-9P2 or paste share link"
                    aria-label="Transfer code or share link"
                    className="w-full min-h-[48px] px-4 py-2.5 font-mono text-base sm:text-sm tracking-wide bg-white border border-[#AEBAC5] rounded-xl text-[#0F172A] placeholder:font-sans placeholder:tracking-normal placeholder:text-[#64748B] focus:outline-none focus:ring-2 focus:ring-[#8DAD00]"
                  />

                  <button
                    type="button"
                    onClick={() => setShowKeyField((v) => !v)}
                    className="min-h-[36px] text-xs font-medium text-[#3F5200] hover:underline cursor-pointer"
                  >
                    {showKeyField || keyInput ? 'Hide decryption key' : 'Add separate decryption key'}
                  </button>

                  {(showKeyField || keyInput) && (
                    <input
                      id="receive-key-input"
                      type="text"
                      value={keyInput}
                      onChange={(e) => onChangeKeyInput(e.target.value)}
                      placeholder="Base64URL decryption key"
                      aria-label="Decryption key"
                      autoComplete="off"
                      className="w-full min-h-[46px] px-3.5 py-2 font-mono text-base sm:text-xs bg-white border border-[#AEBAC5] rounded-xl text-[#0F172A] placeholder:text-[#64748B] focus:outline-none focus:ring-2 focus:ring-[#8DAD00]"
                    />
                  )}

                  <button
                    type="submit"
                    disabled={normalizeRoomCode(codeInput).length < 6}
                    className="w-full min-h-[48px] px-5 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] disabled:opacity-45 rounded-xl transition-colors cursor-pointer"
                  >
                    Connect &amp; Receive
                  </button>
                </form>
              )}
            </div>
          </div>
        ) : status === 'connecting' ? (
          <div className="py-12 flex flex-col items-center text-center gap-3">
            <RefreshCw className="h-7 w-7 animate-spin text-[#3F5200]" aria-hidden="true" />
            <h2 className="text-base font-semibold text-[#0F172A]">Connecting securely...</h2>
            <p className="text-xs text-[#4C5B6E]">
              {activeRoomCode ? `Room ${formatRoomCode(activeRoomCode)} · ` : ''}Negotiating direct encrypted link
            </p>
            <button
              type="button"
              onClick={onDisconnect}
              className="mt-2 text-xs font-medium text-[#4C5B6E] hover:text-red-700 cursor-pointer"
            >
              Cancel
            </button>
          </div>
        ) : status === 'awaiting-passphrase' ? (
          <form onSubmit={handlePassphraseSubmit} className="space-y-5">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#B2D902]/25 text-[#3F5200]">
                <Lock className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-lg font-semibold text-[#0F172A]">Passphrase required</h2>
                <p className="mt-1 text-sm text-[#4C5B6E]">
                  Enter the sender&apos;s passphrase to unlock and download these files.
                </p>
              </div>
            </div>

            <div className="relative">
              <input
                type={showPassphrase ? 'text' : 'password'}
                value={passphraseInput}
                onChange={(e) => setPassphraseInput(e.target.value)}
                placeholder="Enter passphrase"
                autoComplete="current-password"
                autoFocus
                className="w-full min-h-[48px] pl-4 pr-12 py-3 text-base sm:text-sm bg-white border border-[#AEBAC5] rounded-xl text-[#0F172A] placeholder:text-[#64748B] focus:outline-none focus:ring-2 focus:ring-[#8DAD00]"
              />
              <button
                type="button"
                onClick={() => setShowPassphrase((v) => !v)}
                aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-md text-[#4C5B6E] hover:text-[#0F172A] cursor-pointer"
              >
                {showPassphrase ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>

            {errorMessage && (
              <p className="text-sm text-red-700" role="alert">
                {errorMessage}
              </p>
            )}

            <div className="flex gap-3">
              <button
                type="submit"
                className="flex-1 min-h-[46px] px-5 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-xl transition-colors cursor-pointer"
              >
                Unlock Files
              </button>
              <button
                type="button"
                onClick={onDisconnect}
                className="min-h-[46px] px-4 py-2.5 text-sm font-medium text-[#4C5B6E] hover:text-[#0F172A] rounded-xl cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          /* Active download / completed state */
          <div className="flex flex-col gap-6">
            <div className="flex items-start justify-between gap-3 pb-4 border-b border-[#D6DFE6]">
              <div className="flex items-start gap-3">
                {status === 'completed' && (
                  <CheckCircle2
                    className="sharepro-check-pop h-6 w-6 text-emerald-600 shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                )}
                <div>
                  <h2 className="text-lg font-semibold text-[#0F172A]">
                    {status === 'completed'
                      ? 'Downloaded & Verified'
                      : status === 'receiving'
                        ? 'Receiving Files'
                        : 'Ready to Download'}
                  </h2>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-[#4C5B6E]">
                    {isLanRoute ? (
                      <Wifi className="h-3.5 w-3.5 text-[#3F5200] shrink-0" aria-hidden="true" />
                    ) : isWanRoute ? (
                      <Globe className="h-3.5 w-3.5 text-[#334155] shrink-0" aria-hidden="true" />
                    ) : null}
                    <span className={isLanRoute ? 'font-semibold text-[#3F5200]' : 'font-medium text-[#334155]'}>
                      {transportLabel}
                    </span>
                    {manifest && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">{formatBytes(manifest.totalBytes)}</span>
                      </>
                    )}
                    {wakeLockActive && status === 'receiving' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Screen awake</span>
                      </>
                    )}
                  </p>
                </div>
              </div>

              {(status === 'receiving' || status === 'completed') && (
                <span className="font-mono text-xl font-semibold tabular-nums text-[#0F172A]">
                  {progressPercent}%
                </span>
              )}
            </div>

            {(status === 'receiving' || status === 'completed') && (
              <div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-[#DCE3E9]">
                  <div
                    className={`h-full w-full origin-left transition-transform duration-150 ${
                      status === 'completed' ? 'bg-emerald-600' : 'bg-[#B2D902]'
                    }`}
                    style={{ transform: `scaleX(${progressRatio})` }}
                  />
                </div>
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-xs font-mono tabular-nums text-[#4C5B6E]">
                  <span>
                    {formatBytes(metrics.bytesTransferred)} / {formatBytes(metrics.totalBytes)}
                  </span>
                  {status === 'receiving' ? (
                    <span>
                      {formatSpeed(metrics.speedBytesPerSec)} · ETA {formatEta(metrics.etaSeconds)}
                    </span>
                  ) : (
                    <span className="font-sans font-medium text-emerald-700">Saved automatically</span>
                  )}
                </div>
              </div>
            )}

            {manifest && (
              <ul className="max-h-64 overflow-y-auto divide-y divide-[#E2E8EE]">
                {manifest.files.map((file) => {
                  const fp = metrics.files.find((item) => item.fileIndex === file.index);
                  const saved = receivedBlobs.find((b) => b.fileIndex === file.index);
                  const pct =
                    fp && file.size > 0
                      ? Math.min(100, Math.round((fp.bytesTransferred / file.size) * 100))
                      : 0;
                  return (
                    <li key={file.index} className="flex items-center justify-between gap-3 py-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#E2E8EE] text-[#334155]">
                          <FileTypeIcon mime={file.type} name={file.name} />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-medium text-[#0F172A] truncate">
                            {sanitizeFilename(file.name)}
                          </p>
                          <p className="font-mono text-xs tabular-nums text-[#4C5B6E] truncate">
                            {formatBytes(file.size)}
                            {saved?.verified && saved?.sha256 && (
                              <span className="ml-1.5 text-emerald-700">
                                · SHA-256 {formatShortSha256(saved.sha256)}
                              </span>
                            )}
                          </p>
                        </div>
                      </div>

                      <div className="shrink-0">
                        {saved?.blob ? (
                          <button
                            type="button"
                            onClick={() => {
                              setAutoResetSeconds(null);
                              onSaveBlob(saved);
                            }}
                            className="inline-flex min-h-[40px] items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#3F5200] hover:bg-[#B2D902]/20 rounded-lg transition-colors cursor-pointer"
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                            Save Again
                          </button>
                        ) : saved?.savedToDisk ? (
                          <span className="text-xs font-medium text-emerald-700">Saved</span>
                        ) : status === 'receiving' && fp ? (
                          <span className="font-mono text-xs tabular-nums text-[#3F5200]">
                            {fp.status === 'done' ? 'Done' : fp.status === 'active' ? `${pct}%` : 'Pending'}
                          </span>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {status === 'ready' && canStreamToDisk && manifest && (
              <label className="pt-4 border-t border-[#D6DFE6] flex min-h-[44px] items-center justify-between gap-4 cursor-pointer">
                <span className="flex items-center gap-2.5 text-sm text-[#1E293B]">
                  <HardDriveDownload className="h-4 w-4 text-[#4C5B6E] shrink-0" aria-hidden="true" />
                  <span className="font-medium">Stream straight to disk</span>
                </span>
                <input
                  type="checkbox"
                  checked={streamToDiskEnabled}
                  onChange={(e) => onToggleStreamToDisk(e.target.checked)}
                  className="h-5 w-5 sm:h-4 sm:w-4 accent-[#8CAE00] rounded shrink-0 cursor-pointer"
                />
              </label>
            )}

            {errorMessage && (
              <p className="text-sm text-red-700" role="alert">
                {errorMessage}
              </p>
            )}

            <div className="pt-4 border-t border-[#D6DFE6] flex flex-wrap items-center justify-between gap-3">
              {status === 'ready' ? (
                <>
                  <button
                    type="button"
                    onClick={onStartDownload}
                    className="flex-1 min-h-[48px] inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] rounded-xl transition-colors cursor-pointer"
                  >
                    <Download className="h-4 w-4" aria-hidden="true" />
                    Download {manifest && manifest.files.length > 1 ? `All (${manifest.files.length})` : 'File'}
                  </button>
                  <button
                    type="button"
                    onClick={onDisconnect}
                    className="min-h-[48px] px-4 py-2.5 text-sm font-medium text-[#4C5B6E] hover:text-[#0F172A] rounded-xl cursor-pointer"
                  >
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={onDisconnect}
                    className="min-h-[44px] sm:min-h-[40px] px-4 py-2 text-sm font-medium text-[#0F172A] bg-[#D5DCE3] hover:bg-[#C5CFD8] rounded-xl sm:rounded-lg transition-colors cursor-pointer"
                  >
                    {status === 'completed' ? 'Done' : 'Cancel'}
                  </button>
                  {status === 'completed' && autoResetSeconds !== null && (
                    <div className="flex items-center gap-2 text-xs text-[#4C5B6E]">
                      <span className="font-mono tabular-nums">Resetting in {autoResetSeconds}s</span>
                      <span aria-hidden="true">·</span>
                      <button
                        type="button"
                        onClick={() => setAutoResetSeconds(null)}
                        className="font-medium text-[#3F5200] hover:underline cursor-pointer"
                      >
                        Stay
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      <QrScannerModal
        open={scannerOpen}
        onClose={() => setScannerOpen(false)}
        onScan={onScannedQr}
      />
    </section>
  );
}
