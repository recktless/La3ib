import React, { useEffect, useState } from 'react';
import { fetchPrivateSupportAttachmentBlob } from '../../lib/firebase';
import { isSafeSupportImageDataUri, isTrustedSupportStorageUrl } from '../../lib/supportSecurity';

interface SecureAttachmentImageProps {
  url: string;
  alt: string;
  className?: string;
  onResolvedUrl?: (resolvedSrc: string) => void;
}

/**
 * Renders support ticket image attachments securely:
 * - Bounded base64 raster data URIs render directly.
 * - Private `supportAttachments/*` Cloud Storage references are fetched via authenticated
 *   `/api/storage/download` (`fetchPrivateSupportAttachmentBlob`) into an ephemeral `blob:` URL
 *   and automatically revoked on unmount (compatible with locked-down zero-lookup `storage.rules`).
 */
export const SecureAttachmentImage: React.FC<SecureAttachmentImageProps> = ({
  url,
  alt,
  className,
  onResolvedUrl
}) => {
  const [resolvedSrc, setResolvedSrc] = useState<string>(() =>
    isSafeSupportImageDataUri(url) ? url : ''
  );

  useEffect(() => {
    let active = true;
    let revokeFn: (() => void) | null = null;

    if (isSafeSupportImageDataUri(url)) {
      setResolvedSrc(url);
      onResolvedUrl?.(url);
      return;
    }

    if (!isTrustedSupportStorageUrl(url)) {
      setResolvedSrc('');
      return;
    }

    fetchPrivateSupportAttachmentBlob(url)
      .then((res) => {
        if (!active) {
          res.revoke();
          return;
        }
        revokeFn = res.revoke;
        setResolvedSrc(res.objectUrl);
        onResolvedUrl?.(res.objectUrl);
      })
      .catch(() => {
        if (active) setResolvedSrc('');
      });

    return () => {
      active = false;
      revokeFn?.();
    };
  }, [url]);

  if (!resolvedSrc) {
    return <div className={`${className || ''} bg-slate-200 dark:bg-slate-800 animate-pulse`} aria-label={alt} />;
  }

  return <img src={resolvedSrc} alt={alt} className={className} />;
};
