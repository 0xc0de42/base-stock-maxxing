/** The release that the staging fixtures belong to. */
export const stageRelease = `${"d".repeat(40)}-1-1`;

/** The credential file as the host writes it. */
export function credentialText({
  token,
  release = stageRelease,
  environment = "stage",
  expires = Math.floor(Date.now() / 1000) + 3600,
}: {
  token: string;
  release?: string;
  environment?: string;
  expires?: number;
}): string {
  return `environment=${environment}\nrelease=${release}\nexpires=${expires}\ntoken=${token}\n`;
}
