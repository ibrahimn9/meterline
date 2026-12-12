/**
 * The API origin shown in copyable commands. Set at build time; without it the commands keep a
 * `$METERLINE_API` placeholder rather than guess a host.
 */
export const PUBLIC_API_URL: string =
  import.meta.env.VITE_PUBLIC_API_URL?.replace(/\/+$/, '') ?? '$METERLINE_API';
