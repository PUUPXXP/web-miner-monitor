// Older Windows agents labelled every non-NVIDIA display adapter as AMD.
export function discreteVendor(name) {
  if (/virtual|simulated|remote|basic display|hyper-v|vmware|virtio|vgpu|grid|passthru|integrated|\biGPU\b|tegra|jetson|\bAPU\b|\d+-\d+[QABC]\b/i.test(name)) return null;
  if (/\b(?:ION|nForce|GeForce\s+(?:6[1-2]50|7[01][025]0|8[123]00|9[134]00)\b)/i.test(name)) return null;
  if (/\b(?:geforce|quadro|tesla|titan|RTX|GTX)\b/i.test(name) ||
      /\bNVIDIA\s+(?:[ABHLPTV]\d{1,3}|CMP\s+\d+)/i.test(name)) return 'nvidia';
  if (/\b(?:Radeon|FirePro|Instinct)\b/i.test(name) &&
      /\b(?:RX\s+(?:Vega\s+(?:56|64)|\d{3,4}(?:M|S|X|XT|XTX)?)|Pro\s+(?:W[X]?\s*\d+|VII|Vega)|VII|FirePro\s+[A-Z]\d+|MI\d+|R[579]\s+[23]\d{2})\b/i.test(name)) return 'amd';
  return null;
}
