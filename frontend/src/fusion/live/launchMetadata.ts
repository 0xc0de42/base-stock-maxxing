import type { CreateForm } from "../core";

const LINKS = ["website", "twitter", "telegram", "github", "youtube", "debox"] as const;

/** Identity metadata built from the details entered in the identity step. */
export function identityMetadata(form: CreateForm): string {
  const image = form.image || form.imagePreview;
  const links = Object.fromEntries(LINKS.filter((key) => form[key].trim()).map((key) => [key, form[key].trim()]));
  return JSON.stringify({
    name: form.name.trim(),
    symbol: form.symbol.trim().toUpperCase(),
    description: form.description.trim(),
    ...(image && { image }),
    ...(form.website.trim() && { external_url: form.website.trim() }),
    ...(Object.keys(links).length && { links }),
  });
}
