import dockerRegistryV2 from "./templates/docker-registry-v2.json";
import elasticsearchClusterHealth from "./templates/elasticsearch-cluster-health.json";
import githubReleaseTag from "./templates/github-release-tag.json";
import kubernetesApiReadiness from "./templates/kubernetes-api-readiness.json";
import mcpServerDiscovery from "./templates/mcp-server-discovery.json";
import ollamaVersion from "./templates/ollama-version.json";
import openaiCompatibleModels from "./templates/openai-compatible-models.json";
import openuptimeReadiness from "./templates/openuptime-readiness.json";
import springBootActuatorHealth from "./templates/spring-boot-actuator-health.json";
import wordpressRestIndex from "./templates/wordpress-rest-index.json";

export type TemplateTranslated = { en: string; zh: string };
export type TemplateInputDocument = {
  key: string;
  type: "string" | "number" | "boolean" | "url" | "secret" | "string-list";
  label: TemplateTranslated;
  description?: TemplateTranslated;
  required?: boolean;
  default?: unknown;
  placeholder?: TemplateTranslated;
};
export type TemplateDocument = {
  version: number;
  id: string;
  name: TemplateTranslated;
  description: TemplateTranslated;
  privateReachability?: boolean;
  listOnly?: boolean;
  inputs: TemplateInputDocument[];
  supportedSettings: string[];
  monitor: Record<string, unknown>;
};

/** Raw version-1 template documents. The API validates them strictly before serving them. */
export const templateDocuments = [
  openuptimeReadiness,
  springBootActuatorHealth,
  ollamaVersion,
  openaiCompatibleModels,
  elasticsearchClusterHealth,
  githubReleaseTag,
  wordpressRestIndex,
  dockerRegistryV2,
  kubernetesApiReadiness,
  mcpServerDiscovery,
] as unknown as TemplateDocument[];

export { MONITOR_TEMPLATE_FIXTURES } from "./fixtures";
export type { HttpTemplateFixture, McpTemplateFixture, MonitorTemplateFixtures, TemplateFixture } from "./fixtures";
export { MONITOR_TEMPLATE_GUIDES, monitorTemplateGuideById } from "./guides";
export type { L, MonitorTemplateGuide } from "./guides";
