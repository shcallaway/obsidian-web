export const nowIso = (): string => new Date().toISOString();

export const log = (
  level: string,
  event: string,
  extra: Record<string, unknown> = {},
): void => {
  console.log(
    JSON.stringify({
      time: nowIso(),
      level,
      service: "obsidian-web-app",
      event,
      ...extra,
    }),
  );
};

export const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);
