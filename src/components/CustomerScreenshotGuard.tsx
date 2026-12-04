import React, { useEffect, useRef, useState } from 'react';
import { ShieldAlert, Lock } from 'lucide-react';
import { UserProfile } from '../types';
import { addAuditLog } from '../services/cargoService';

interface CustomerScreenshotGuardProps {
  userProfile: UserProfile;
}

declare global {
  interface Window {
    AndroidBridge?: { setSecureFlag?: (enabled: boolean) => void };
    Android?: { setSecureScreen?: (enabled: boolean) => void };
    webkit?: {
      messageHandlers?: {
        secureScreen?: { postMessage?: (payload: unknown) => void };
      };
    };
    Capacitor?: {
      Plugins?: {
        PrivacyScreen?: {
          enable?: () => Promise<void> | void;
          disable?: () => Promise<void> | void;
        };
      };
    };
  }
}

function setNativeSecureScreen(enabled: boolean): void {
  try {
    if (window.Capacitor?.Plugins?.PrivacyScreen) {
      if (enabled) {
        window.Capacitor.Plugins.PrivacyScreen.enable?.();
      } else {
        window.Capacitor.Plugins.PrivacyScreen.disable?.();
      }
    }
    window.AndroidBridge?.setSecureFlag?.(enabled);
    window.Android?.setSecureScreen?.(enabled);
    window.webkit?.messageHandlers?.secureScreen?.postMessage?.({ enabled });
  } catch {
    // Native bridge not present in standard web browser
  }
}

/**
 * Multi-layer anti-screenshot & screen-capture protection strictly for logged-in customers
 * across phones, tablets, and desktops:
 * - Instant synchronous CSS DOM blackout (0ms render delay) on capture triggers
 * - Blocks 3-finger mobile screenshot gestures, PrintScreen, Snipping Tool, macOS Cmd+Shift+3/4/5/6,
 *   Print/Save-PDF, Save Page, DevTools shortcuts, right-click/long-press save, and screen sharing (getDisplayMedia)
 * - Auto-shields when switching apps, pulling down notification shade, or losing focus on mobile
 * - Subtle forensic session watermark (email + timestamp) to deter hardware camera/OS captures
 * - Automatically signals native Android FLAG_SECURE / iOS PrivacyScreen bridges when wrapped in a mobile app
 */
export const CustomerScreenshotGuard: React.FC<CustomerScreenshotGuardProps> = ({
  userProfile
}) => {
  const [explicitAlert, setExplicitAlert] = useState(false);
  const [alertReason, setAlertReason] = useState('');
  const [watermarkTime, setWatermarkTime] = useState(() =>
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  );

  const releaseTimerRef = useRef<number | null>(null);
  const lockedUntilRef = useRef<number>(0);
  const lastLoggedAtRef = useRef<number>(0);
  const originalGetDisplayMediaRef = useRef<
    ((constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>) | null
  >(null);

  // Keep forensic watermark timestamp fresh every 30s
  useEffect(() => {
    if (userProfile.role !== 'customer') return;
    const interval = window.setInterval(() => {
      setWatermarkTime(
        new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      );
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [userProfile.role]);

  useEffect(() => {
    if (userProfile.role !== 'customer') return;

    document.body.dataset.customerProtected = 'true';
    setNativeSecureScreen(true);

    // Block browser-based screen recording / screen sharing API while customer is signed in
    try {
      const mediaDevices = navigator.mediaDevices as MediaDevices & {
        getDisplayMedia?: (constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>;
      };
      if (mediaDevices && typeof mediaDevices.getDisplayMedia === 'function') {
        originalGetDisplayMediaRef.current = mediaDevices.getDisplayMedia.bind(mediaDevices);
        Object.defineProperty(mediaDevices, 'getDisplayMedia', {
          configurable: true,
          writable: true,
          value: async () => {
            triggerInstantBlackout('Screen Recording / Share API Blocked', 3200, true);
            throw new DOMException(
              'Screen recording is disabled for customer accounts.',
              'NotAllowedError'
            );
          }
        });
      }
    } catch {
      // Ignore read-only mediaDevices implementations
    }

    const syncBlackout = (active: boolean) => {
      if (active) {
        document.body.dataset.customerBlackout = 'true';
      } else {
        delete document.body.dataset.customerBlackout;
      }
    };

    const logCaptureAttempt = (trigger: string) => {
      const now = Date.now();
      if (now - lastLoggedAtRef.current < 8_000) return;
      lastLoggedAtRef.current = now;
      addAuditLog(
        'customer_screenshot_blocked',
        userProfile.fullName || userProfile.email || 'Customer',
        'customer',
        `Blocked screenshot/capture attempt (${trigger}) for logged-in customer ${userProfile.email || userProfile.uid}.`,
        userProfile.uid
      ).catch(() => {});
    };

    const clearShieldIfSafe = () => {
      if (Date.now() < lockedUntilRef.current) return;
      if (document.hidden) return;
      syncBlackout(false);
      setExplicitAlert(false);
      setAlertReason('');
    };

    const triggerInstantBlackout = (
      trigger: string,
      durationMs = 2800,
      isExplicit = true
    ) => {
      // Synchronous DOM blackout happens BEFORE React paints so capture frames see a blank screen
      syncBlackout(true);

      if (isExplicit) {
        lockedUntilRef.current = Date.now() + durationMs;
        setExplicitAlert(true);
        setAlertReason(trigger);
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
          releaseTimerRef.current = null;
          if (!document.hidden && document.hasFocus()) {
            clearShieldIfSafe();
          }
        }, durationMs);
      }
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
      // Mobile / external hardware volume or camera capture keys when forwarded to browser
      if (
        key === 'audiovolumedown' ||
        key === 'audiovolumeup' ||
        key === 'camera' ||
        code === 'volumedown' ||
        code === 'volumeup'
      ) {
        return 'Device Hardware Capture Key';
      }
      // Windows Snipping Tool (Win + Shift + S)
      if (e.metaKey && e.shiftKey && key === 's') {
        return 'Snipping Shortcut (Win/Cmd+Shift+S)';
      }
      // macOS Screen Capture (Cmd + Shift + 3/4/5/6)
      if (e.metaKey && e.shiftKey && ['3', '4', '5', '6'].includes(key)) {
        return `Screen Capture Shortcut (Cmd+Shift+${key})`;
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
        triggerInstantBlackout(trigger, 3000, true);
        return;
      }

      // Block Ctrl/Cmd+C outside editable fields so page contents cannot be copied
      if (
        (e.ctrlKey || e.metaKey) &&
        (e.key || '').toLowerCase() === 'c' &&
        !isEditableTarget(e.target)
      ) {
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
        triggerInstantBlackout('PrintScreen', 3000, true);
      }
    };

    // Detect 3-finger Android screenshot gesture immediately on touchstart / touchmove
    const handleTouchGesture = (e: TouchEvent) => {
      if (e.touches && e.touches.length >= 3) {
        e.preventDefault();
        e.stopPropagation();
        triggerInstantBlackout('Mobile 3-Finger Screenshot Gesture', 3200, true);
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

    const handleSelectStart = (e: Event) => {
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
      triggerInstantBlackout('Browser Print / Save PDF', 3500, true);
    };

    const handleAfterPrint = () => {
      clearShieldIfSafe();
    };

    // Instant blackout whenever app goes to background, app switcher, notification shade, or loses focus
    const handleBlur = () => {
      syncBlackout(true);
    };

    const handlePageHide = () => {
      syncBlackout(true);
    };

    const handleFreeze = () => {
      syncBlackout(true);
    };

    const handleFocus = () => {
      clearShieldIfSafe();
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        syncBlackout(true);
      } else {
        clearShieldIfSafe();
      }
    };

    // Fast polling guard catches mobile OS overlays (iOS Control Center / AssistiveTouch / Android overlay)
    // that occasionally steal window focus without emitting a blur event
    const focusPollInterval = window.setInterval(() => {
      if (document.hidden || !document.hasFocus()) {
        syncBlackout(true);
      }
    }, 200);

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('keyup', handleKeyUp, true);
    document.addEventListener('touchstart', handleTouchGesture, { capture: true, passive: false });
    document.addEventListener('touchmove', handleTouchGesture, { capture: true, passive: false });
    document.addEventListener('contextmenu', handleContextMenu, true);
    document.addEventListener('copy', handleCopy, true);
    document.addEventListener('selectstart', handleSelectStart, true);
    document.addEventListener('dragstart', handleDragStart, true);
    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('freeze', handleFreeze);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      delete document.body.dataset.customerProtected;
      delete document.body.dataset.customerBlackout;
      setNativeSecureScreen(false);
      window.clearInterval(focusPollInterval);

      if (releaseTimerRef.current) {
        window.clearTimeout(releaseTimerRef.current);
        releaseTimerRef.current = null;
      }

      // Restore getDisplayMedia on logout
      try {
        const mediaDevices = navigator.mediaDevices as MediaDevices & {
          getDisplayMedia?: (constraints?: DisplayMediaStreamOptions) => Promise<MediaStream>;
        };
        if (mediaDevices && originalGetDisplayMediaRef.current) {
          Object.defineProperty(mediaDevices, 'getDisplayMedia', {
            configurable: true,
            writable: true,
            value: originalGetDisplayMediaRef.current
          });
          originalGetDisplayMediaRef.current = null;
        }
      } catch {
        // ignore
      }

      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('keyup', handleKeyUp, true);
      document.removeEventListener('touchstart', handleTouchGesture, true);
      document.removeEventListener('touchmove', handleTouchGesture, true);
      document.removeEventListener('contextmenu', handleContextMenu, true);
      document.removeEventListener('copy', handleCopy, true);
      document.removeEventListener('selectstart', handleSelectStart, true);
      document.removeEventListener('dragstart', handleDragStart, true);
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('freeze', handleFreeze);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [userProfile.role, userProfile.uid, userProfile.fullName, userProfile.email]);

  if (userProfile.role !== 'customer') return null;

  const watermarkLabel = `${userProfile.email || userProfile.fullName || 'PROTECTED'} • ${watermarkTime}`;

  const handleResumeTap = () => {
    if (Date.now() < lockedUntilRef.current) return;
    if (document.hidden) return;
    try {
      window.focus();
    } catch {
      // ignore
    }
    delete document.body.dataset.customerBlackout;
    setExplicitAlert(false);
    setAlertReason('');
  };

  return (
    <>
      {/* Subtle forensic session watermark (non-interactive, discourages external camera/OS capture) */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-[9990] overflow-hidden select-none opacity-[0.045]"
      >
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-12 -rotate-[24deg] scale-125 h-full w-full items-center justify-items-center">
          {Array.from({ length: 12 }).map((_, idx) => (
            <span
              key={idx}
              className="text-[11px] font-mono font-bold tracking-widest text-slate-900 whitespace-nowrap"
            >
              {watermarkLabel}
            </span>
          ))}
        </div>
      </div>

      {/* Permanently mounted privacy curtain toggled synchronously via body[data-customer-blackout="true"] */}
      <div
        data-customer-shield-overlay="true"
        onClick={handleResumeTap}
        onTouchEnd={handleResumeTap}
        className="fixed inset-0 z-[99999] bg-[#060b18] flex items-center justify-center p-6 select-none"
        aria-live="assertive"
      >
        <div className="max-w-sm w-full text-center space-y-3">
          <div className="w-14 h-14 rounded-2xl bg-red-500/15 border border-red-500/40 text-red-400 flex items-center justify-center mx-auto">
            {explicitAlert ? (
              <ShieldAlert className="w-7 h-7" />
            ) : (
              <Lock className="w-7 h-7" />
            )}
          </div>
          <h3 className="text-base font-black text-white tracking-wide">
            {explicitAlert ? 'Screenshots Are Disabled' : 'Screen Protected'}
          </h3>
          <p className="text-xs text-slate-400 leading-relaxed">
            {explicitAlert
              ? 'Screen capture, screen recording, printing, and copying are restricted on all devices while signed in.'
              : 'Tap or return to this screen to continue viewing your account securely.'}
          </p>
          {explicitAlert && alertReason && (
            <p className="text-[10px] font-mono text-red-300/80 uppercase tracking-wider">
              Blocked: {alertReason}
            </p>
          )}
        </div>
      </div>
    </>
  );
};
