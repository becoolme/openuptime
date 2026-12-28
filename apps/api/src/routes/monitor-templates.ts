import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../env";
import {
  monitorTemplateById,
  monitorTemplates as catalog,
  prepareTemplateDraft,
  publicTemplate,
  TemplateValidationError,
} from "../monitor-templates";

const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

/** Read-only draft preparation. Values can be secrets, so they belong in a body rather than in a shareable URL query. */
export const monitorTemplateDraftSchema = z.object({
  inputs: z.record(z.string(), z.unknown()).default({}).describe("Values keyed by the template's input keys. Secret values are used only to build the returned draft; sharing a template link never includes them."),
}).strict();

function template(id: string) {
  return TEMPLATE_ID.test(id) ? monitorTemplateById(id) : undefined;
}

export const monitorTemplates = new Hono<AppEnv>()
  .get("/", (c) => {
    c.header("cache-control", "no-store");
    return c.json({ version: 1, templates: catalog.map((entry) => publicTemplate(entry)) });
  })
  .get("/:id", (c) => {
    const entry = template(c.req.param("id"));
    if (!entry) return c.json({ error: "Not found" }, 404);
    c.header("cache-control", "no-store");
    return c.json(publicTemplate(entry, true));
  })
  .post("/:id/draft", zValidator("json", monitorTemplateDraftSchema), (c) => {
    const entry = template(c.req.param("id"));
    if (!entry) return c.json({ error: "Not found" }, 404);
    try {
      const draft = prepareTemplateDraft(entry, c.req.valid("json").inputs);
      c.header("cache-control", "no-store");
      return c.json({ template: publicTemplate(entry), draft });
    } catch (error) {
      if (error instanceof TemplateValidationError) {
        return c.json({ error: error.message, code: "template_invalid", problems: error.problems }, 400);
      }
      throw error;
    }
  });
