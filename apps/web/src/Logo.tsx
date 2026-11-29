/** ERP4 brand (docs/brand). Both forms take the text color, so they follow light and dark mode. */
export function Mark({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <svg
      viewBox="343 330 569 594"
      fill="currentColor"
      className={className}
      role="img"
      aria-label="ERP4"
    >
      <polygon points="666,340 826,340 505,709 733,709 733,913 636,913 636,793 353,793 353,709" />
      <polygon points="817,492 817,659 670,659" />
      <rect x="816" y="659" width="86" height="134" />
    </svg>
  );
}

export function Wordmark({ className = 'h-5 w-16' }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="ERP4"
      className={`block bg-current ${className}`}
      style={{
        maskImage: 'url(/brand/erp4-wordmark-mask.png)',
        WebkitMaskImage: 'url(/brand/erp4-wordmark-mask.png)',
        maskSize: 'contain',
        WebkitMaskSize: 'contain',
        maskRepeat: 'no-repeat',
        WebkitMaskRepeat: 'no-repeat',
        maskPosition: 'center',
        WebkitMaskPosition: 'center',
      }}
    />
  );
}
