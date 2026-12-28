import { UploadCloud } from 'lucide-react';

interface GlobalDropOverlayProps {
  visible: boolean;
}

export function GlobalDropOverlay({ visible }: GlobalDropOverlayProps) {
  if (!visible) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 backdrop-blur-sm p-6 pointer-events-none"
      aria-live="polite"
    >
      <div className="flex flex-col items-center text-center max-w-md w-full rounded-2xl border-2 border-dashed border-[#0F172A]/45 bg-[#B2D902]/95 px-8 py-12 text-[#0F172A] shadow-2xl">
        <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-xl bg-[#0F172A]/12">
          <UploadCloud className="h-7 w-7" aria-hidden="true" />
        </div>
        <h2 className="text-xl font-semibold tracking-tight">Drop files or folders to share</h2>
        <p className="mt-2 text-sm text-[#1E293B]/85">
          Files are encrypted directly in your browser before leaving your device.
        </p>
      </div>
    </div>
  );
}
