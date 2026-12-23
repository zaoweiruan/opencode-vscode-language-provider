export const VENDOR_IDS = [
  "freemodel-dev",
  "orcarouter_another",
  "100milionseek",
  "amd-cn-radeon",
  "SenseNova",
  "nvidia_mirror",
  "tokenrouter",
  "openai-compatible",
  "agnes",
  "ant-ling",
] as const;

export type VendorId = (typeof VENDOR_IDS)[number];
