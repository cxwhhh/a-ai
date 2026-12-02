import type { ModelVendorId } from "../../../../protocol/src/lib/settings";

/** 统一单色矢量模型厂商图标，使用 currentColor 自动适配浅色与深色界面。 */
export function VendorIcon({
  vendor,
  size = 16,
  className,
}: {
  vendor: ModelVendorId;
  size?: number;
  className?: string;
}) {
  switch (vendor) {
    case "openai":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M12 3.2a4.4 4.4 0 0 1 3.8 2.2 4.4 4.4 0 0 1 5.1 3.2 4.4 4.4 0 0 1-1.9 5.3 4.4 4.4 0 0 1-3.1 6.1 4.4 4.4 0 0 1-5.8-1 4.4 4.4 0 0 1-5.6-2.9 4.4 4.4 0 0 1 1.6-5.2 4.4 4.4 0 0 1 3-6.1A4.4 4.4 0 0 1 12 3.2Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <polygon points="12,8.4 15.1,10.2 15.1,13.8 12,15.6 8.9,13.8 8.9,10.2" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          <path d="M12 3.4v5M15.1 10.2l4.3-2.4M15.1 13.8l4 2.5M12 15.6v4.9M8.9 13.8l-4.2 2.4M8.9 10.2 4.7 7.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
    case "anthropic":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M12 2.6v7M12 14.4v7M2.6 12h7M14.4 12h7M5.3 5.3l4.9 4.9M13.8 13.8l4.9 4.9M18.7 5.3l-4.9 4.9M10.2 13.8l-4.9 4.9M7.6 3.5l2.8 6.1M13.6 14.4l2.8 6.1M20.5 7.6l-6.1 2.8M9.6 13.6l-6.1 2.8"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      );
    case "google":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M12 2.8 14.8 9.2 21.2 12 14.8 14.8 12 21.2 9.2 14.8 2.8 12 9.2 9.2Z"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
          <path d="M12 2.8v18.4M2.8 12h18.4M7.2 7.2l9.6 9.6M16.8 7.2l-9.6 9.6" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" opacity="0.72" />
        </svg>
      );
    case "qwen":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <polygon points="12,3 19.8,7.5 19.8,16.5 12,21 4.2,16.5 4.2,7.5" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
          <path d="M4.2 7.5 12 12l7.8-4.5M12 12v9" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
        </svg>
      );
    case "moonshot":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M9.5 6.8a5.2 5.2 0 1 0 0 10.4 5.2 5.2 0 0 0 0-10.4Zm0 2.7a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5Z"
            fill="currentColor"
          />
          <circle cx="17.4" cy="9.2" r="2.1" fill="currentColor" />
          <path d="M15.6 13.4c1.3 0 2.6.9 3.6 2.8H14a5.8 5.8 0 0 0 1.6-2.8Z" fill="currentColor" />
        </svg>
      );
    case "deepseek":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M4.2 13.8c0-3.7 3.2-6.5 7.2-6.5 2.6 0 4.8 1.2 6.1 3.1.8-1.5 1.8-2.4 2.8-2.7-.2 1.8-.8 3.2-1.8 4.4.3.7.4 1.3.4 2 0 3.4-3.3 5.7-7.7 5.7-4 0-7-2.4-7-6Z"
            fill="currentColor"
            fillOpacity="0.18"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="9.6" cy="13.1" r="1.2" fill="currentColor" />
          <path d="M9.6 7.5c.3-1.4 1.1-2.5 2.2-3.1M11.6 7.4c.6-1 1.5-1.7 2.5-1.9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    case "ollama":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M7.5 10.2V5.6c0-.9 1.2-1.3 1.8-.6l1.5 2h2.4l1.5-2c.6-.7 1.8-.3 1.8.6v4.6a5.8 5.8 0 0 1 1.3 3.7c0 3.3-2.6 5.8-5.8 5.8s-5.8-2.5-5.8-5.8c0-1.4.5-2.7 1.3-3.7Z"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="9.8" cy="13" r="1" fill="currentColor" />
          <circle cx="14.2" cy="13" r="1" fill="currentColor" />
          <path d="M11 15.5h2M12 15.5v1.3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
    case "builtin":
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <path
            d="M12 3.2 14.2 9.4 20.5 11.6 14.2 13.8 12 20 9.8 13.8 3.5 11.6 9.8 9.4Z"
            fill="currentColor"
            fillOpacity="0.18"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "custom":
    default:
      return (
        <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden>
          <rect x="4" y="4" width="6.5" height="6.5" rx="2" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.5" />
          <rect x="13.5" y="4" width="6.5" height="6.5" rx="2" stroke="currentColor" strokeWidth="1.5" />
          <rect x="4" y="13.5" width="6.5" height="6.5" rx="2" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="16.75" cy="16.75" r="3.25" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
  }
}
