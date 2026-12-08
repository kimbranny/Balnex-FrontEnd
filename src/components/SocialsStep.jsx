import { SOCIAL_FIELDS } from "../lib/socialLinks";

// Simple recognisable platform marks (inline SVG, no external assets).
const ICONS = {
  website: (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.6 2.4 3.9 5.4 3.9 9S14.6 18.6 12 21c-2.6-2.4-3.9-5.4-3.9-9S9.4 5.4 12 3z" />
    </svg>
  ),
  twitter: (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  ),
  telegram: (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M21.5 3.2 2.7 10.5c-1.1.4-1.1 1.1-.2 1.4l4.8 1.5 1.8 5.6c.2.6.1.9.7.9.5 0 .7-.2 1-.5l2.3-2.2 4.8 3.5c.9.5 1.5.2 1.7-.8l3.2-15.2c.3-1.3-.5-1.9-1.3-1.5zM8.4 13l9.6-6c.5-.3.9-.1.5.2l-7.8 7-.3 3.2z" />
    </svg>
  ),
  discord: (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M19.3 5.4A17 17 0 0 0 15.1 4l-.5 1a15.7 15.7 0 0 0-5.2 0L8.9 4a17 17 0 0 0-4.2 1.4C2 9.4 1.3 13.3 1.6 17.2A17.1 17.1 0 0 0 6.8 19.8l1.1-1.8a11 11 0 0 1-1.7-.8l.4-.3a12.3 12.3 0 0 0 10.8 0l.4.3c-.5.3-1.1.6-1.7.8l1.1 1.8a17 17 0 0 0 5.2-2.6c.4-4.5-.7-8.4-3.1-11.8zM8.7 14.8c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2zm6.6 0c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2z" />
    </svg>
  ),
};

export const SocialIcon = ({ name }) => <span className={`social-icon social-${name}`}>{ICONS[name]}</span>;

// Step 2 (optional): four link fields. The parent owns the values and validation (so they survive Back/Continue).
export default function SocialsStep({ values, errors, onChange, onBlurField }) {
  return (
    <div className="social-fields">
      {SOCIAL_FIELDS.map((field) => (
        <div className="field" key={field.key}>
          <label htmlFor={`social-${field.key}`}>
            {field.label} <span className="optional-tag">optional</span>
          </label>
          <div className="social-input">
            <SocialIcon name={field.key} />
            <input
              id={`social-${field.key}`}
              type="url"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck="false"
              placeholder={field.placeholder}
              value={values[field.key]}
              aria-invalid={errors[field.key] ? "true" : undefined}
              aria-describedby={errors[field.key] ? `social-${field.key}-error` : undefined}
              onChange={(e) => onChange(field.key, e.target.value)}
              onBlur={() => onBlurField?.(field.key)}
            />
          </div>
          {errors[field.key] && (
            <small className="field-error" id={`social-${field.key}-error`} role="alert">
              {errors[field.key]}
            </small>
          )}
        </div>
      ))}
    </div>
  );
}
