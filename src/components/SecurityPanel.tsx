import { useState } from 'react';
import { CheckCircle2, KeyRound, Lock, ShieldCheck, XCircle, Zap } from 'lucide-react';
import { runCryptoSelfCheck } from '../lib/crypto';
import type { SelfCheckResult } from '../types/share';

const SECURITY_POINTS = [
  {
    icon: Lock,
    title: 'AES-256-GCM Encryption',
    summary: 'Every file chunk is encrypted in your browser before sending.',
  },
  {
    icon: KeyRound,
    title: 'Keys Stay With You',
    summary: 'Share keys live in the URL hash and never hit the server.',
  },
  {
    icon: Zap,
    title: 'Direct P2P Transfer',
    summary: 'Devices connect directly with no cloud file storage.',
  },
  {
    icon: ShieldCheck,
    title: 'Optional Passphrase',
    summary: 'Add a passphrase for an extra PBKDF2-SHA256 lock.',
  },
];

export function SecurityPanel() {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<SelfCheckResult | null>(null);

  const handleRunCheck = async () => {
    setChecking(true);
    const outcome = await runCryptoSelfCheck();
    setResult(outcome);
    setChecking(false);
  };

  return (
    <section className="sharepro-panel-enter mx-auto max-w-3xl space-y-6">
      <div className="rounded-2xl border border-[#AEBAC5] bg-[#F1F4F6] p-5 sm:p-7 shadow-[0_1px_2px_rgba(15,23,42,0.06)]">
        <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-[#0F172A]">
          End-to-end encrypted
        </h1>

        <div className="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-4 sm:gap-y-5 border-t border-[#D6DFE6] pt-5">
          {SECURITY_POINTS.map((item) => {
            const Icon = item.icon;
            return (
              <div key={item.title} className="flex items-start gap-3">
                <Icon className="h-4 w-4 text-[#3F5200] shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <h2 className="text-sm font-semibold text-[#0F172A]">{item.title}</h2>
                  <p className="mt-0.5 text-xs leading-relaxed text-[#4C5B6E]">{item.summary}</p>
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-6 pt-5 border-t border-[#D6DFE6] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3.5">
          <div className="flex items-center gap-2 text-xs sm:text-sm text-[#4C5B6E]">
            {result ? (
              <>
                {result.passed ? (
                  <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
                ) : (
                  <XCircle className="h-4 w-4 text-red-600 shrink-0" aria-hidden="true" />
                )}
                <span className="font-medium text-[#0F172A]">
                  {result.passed ? 'Engine verified' : 'Verification failed'}
                </span>
                <span className="font-mono tabular-nums">
                  · {result.elapsedMs.toFixed(1)} ms
                </span>
              </>
            ) : (
              <span>Verify local browser encryption</span>
            )}
          </div>

          <button
            type="button"
            onClick={handleRunCheck}
            disabled={checking}
            className="w-full sm:w-auto min-h-[44px] sm:min-h-[40px] px-5 py-2 text-sm sm:text-xs font-semibold text-[#0F172A] bg-[#B2D902] hover:bg-[#9EC200] disabled:opacity-60 rounded-xl sm:rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {checking ? 'Checking...' : 'Run Check'}
          </button>
        </div>
      </div>
    </section>
  );
}
