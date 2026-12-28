import { useEffect, RefObject } from 'react';

interface UseSingleQrScannerProps {
  enabled: boolean;
  scannerInputRef: RefObject<HTMLInputElement | null>;
  onQrInputChange: (updater: (prev: string) => string) => void;
  onTriggerScan: () => void;
}

/**
 * Single-Scanner Keyboard-Wedge Capture Hook:
 * Keeps the single QR input continuously focused on the Production Entry screen
 * and captures USB/Bluetooth hardware scanner keystrokes + Enter even if focus drifts.
 */
export function useSingleQrScanner({
  enabled,
  scannerInputRef,
  onQrInputChange,
  onTriggerScan,
}: UseSingleQrScannerProps) {
  useEffect(() => {
    if (!enabled) return;
    const timer = window.setTimeout(() => {
      scannerInputRef.current?.focus();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [enabled, scannerInputRef]);

  useEffect(() => {
    if (!enabled) return;

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInputFocused =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (isInputFocused) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === 'Enter') {
        e.preventDefault();
        onTriggerScan();
        return;
      }

      if (e.key.length === 1) {
        e.preventDefault();
        scannerInputRef.current?.focus();
        onQrInputChange((prev) => prev + e.key.toUpperCase());
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [enabled, scannerInputRef, onQrInputChange, onTriggerScan]);
}
