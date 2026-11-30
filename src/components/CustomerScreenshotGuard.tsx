import React, { useEffect, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { UserProfile } from '../types';
import { addAuditLog } from '../services/cargoService';

interface CustomerScreenshotGuardProps {
  userProfile: UserProfile;
}

/**
 * Protects logged-in customer sessions against screenshots, print/PDF capture,
 * snipping overlays, context-menu saving, and screen-preview leaks while
 * preserving normal input typing and receipt/file uploads.
 */
export const CustomerScreenshotGuard: React.FC<CustomerScreenshotGuardProps> = ({
  userProfile
}) => {
  const [shieldActive, setShieldActive] = useState(false);
  const [explicitAlert, setExplicitAlert] = useState(false);
  const releaseTimerRef = useRef<number | null>(null);
  const lastLoggedAtRef = useRef<number>(0);

  useEffect(() => {
    if (userProfile.role !== 'customer') return;

    document.body.dataset.customerProtected = 'true';

    const logCaptureAttempt = (trigger: string) => {
      const now = Date.now();
      if (now - lastLoggedAtRef.current < 10_000) return;
      lastLoggedAtRef.current = now;
      addAuditLog(
        'customer_screenshot_blocked',
        userProfile.fullName || userProfile.email || 'Customer',
        'customer',
        `Blocked screenshot/capture attempt (${trigger}) for logged-in customer ${userProfile.email || userProfile.uid}.`,
        userProfile.uid
      ).catch(() => {});
    };

    const flashShield = (trigger: string, durationMs = 2600) => {
      setShieldActive(true);
      setExplicitAlert(true);
      logCaptureAttempt(trigger);

      try {
        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText('').catch(() => {});
        }
      } catch {
        // ignore clipboard permission errors
      }

      if (releaseTimerRef.current) {
        window.clearTimeout(releaseTimerRef.current);
      }
      releaseTimerRef.current = window.setTimeout(() => {
        if (!document.hidden && document.hasFocus()) {
          setShieldActive(false);
          setExplicitAlert(false);
        }
        releaseTimerRef.current = null;
      }, durationMs);
    };

    const isEditableTarget = (target: EventTarget | null): boolean => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        target.isContentEditable
      );
    };

    const isScreenshotKeyEvent = (e: KeyboardEvent): string | null => {
      const key = (e.key || '').toLowerCase();
      const code = (e.code || '').toLowerCase();
      const keyCode = e.keyCode || e.which;

      if (key === 'printscreen' || code === 'printscreen' || keyCode === 44) {
        return 'PrintScreen';
      }
      // Windows Snipping Tool (Win + Shift + S)
      if (e.metaKey && e.shiftKey && key === 's') {
        return 'Snipping Shortcut (Win/Cmd+Shift+S)';
      }
      // macOS Screen Capture (Cmd + Shift + 3/4/5/6)
      if (e.metaKey && e.shiftKey && ['3', '4', '5', '6'].includes(key)) {
        return `macOS Screenshot (Cmd+Shift+${key})`;
      }
      // Print / Save-as-PDF (Ctrl/Cmd + P)
      if ((e.ctrlKey || e.metaKey) && key === 'p') {
        return 'Print / Save PDF (Ctrl/Cmd+P)';
      }
      // Save Page (Ctrl/Cmd + S)
      if ((e.ctrlKey || e.metaKey) && key === 's') {
        return 'Save Page (Ctrl/Cmd+S)';
      }
      // DevTools screenshot/capture shortcuts
      if (
        key === 'f12' ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && ['i', 'j', 'c'].includes(key))
      ) {
        return 'Inspector / Capture Shortcut';
      }
      return null;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      const trigger = isScreenshotKeyEvent(e);
      if (trigger) {
        e.preventDefault();
        e.stopPropagation();
        flashShield(trigger);
        return;
      }

      // Block Ctrl/Cmd+C outside editable fields so page contents cannot be copied
      if ((e.ctrlKey || e.metaKey) && (e.key || '').toLowerCase() === 'c' && !isEditableTarget(e.target)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      const key = (e.key || '').toLowerCase();
      const code = (e.code || '').toLowerCase();
      const keyCode = e.keyCode || e.which;
      if (key === 'printscreen' || code === 'printscreen' || keyCode === 44) {
        e.preventDefault();
        e.stopPropagation();
        flashShield('PrintScreen');
      }
    };

    const handleContextMenu = (e: MouseEvent) => {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
      }
    };

    const handleCopy = (e: ClipboardEvent) => {
      if (!isEditableTarget(e.target)) {
        e.preventDefault();
      }
    };

    const handleDragStart = (e: DragEvent) => {
      if (e.target instanceof HTMLImageElement) {
        e.preventDefault();
      }
    };

    const handleBeforePrint = () => {
      setShieldActive(true);
      setExplicitAlert(true);
      logCaptureAttempt('Browser Print');
    };

    const handleAfterPrint = () => {
      if (!document.hidden && document.hasFocus()) {
        setShieldActive(false);
        setExplicitAlert(false);
      }
    };

    // Hide content whenever window loses focus or goes into background
    // (protects against external snipping tools and mobile app-switcher screenshots)
    const handleBlur = () => {
      setShieldActive(true);
    };

    const handleFocus = () => {
      if (!releaseTimerRef.current) {
        setShieldActive(false);
        setExplicitAlert(false);
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        setShieldActive(true);
      } else if (!releaseTimerRef.current && document.hasFocus()) {
        setShieldActive(false);
        setExplicitAlert(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    document.addEventListener('contextmenu', handleContextMenu, true);
    document.addEventListener('copy', handleCopy, true);
    document.addEventListener('dragstart', handleDragStart, true);
    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      delete document.body.dataset.customerProtected;
      if (releaseTimerRef.current) {
        window.clearTimeout(releaseTimerRef.current);
        releaseTimerRef.current = null;
      }
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      document.removeEventListener('contextmenu', handleContextMenu, true);
      document.removeEventListener('copy', handleCopy, true);
      document.removeEventListener('dragstart', handleDragStart, true);
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [userProfile.role, userProfile.uid, userProfile.fullName, userProfile.email]);

  if (!shieldActive) return null;

  return (
    <div
      className="fixed inset-0 z-[99999] bg-[#060b18] flex items-center justify-center p-6 select-none"
      aria-live="assertive"
    >
      <div className="max-w-sm w-full text-center space-y-3">
        <div className="w-14 h-14 rounded-2xl bg-red-500/15 border border-red-500/40 text-red-400 flex items-center justify-center mx-auto">
          <ShieldAlert className="w-7 h-7" />
        </div>
        <h3 className="text-base font-black text-white tracking-wide">
          {explicitAlert ? 'Screenshots Are Disabled' : 'Screen Protected'}
        </h3>
        <p className="text-xs text-slate-400 leading-relaxed">
          {explicitAlert
            ? 'Screen capture, printing, and copying are restricted while signed in to your customer portal.'
            : 'Return to this window to continue viewing your account securely.'}
        </p>
      </div>
    </div>
  );
};
