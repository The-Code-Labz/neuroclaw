import { getHermesProxyClient } from '../agent/hermes-proxy-client';

const HERMES_IMAGE_MODEL    = 'grok-imagine-image';
const HERMES_IMAGE_MODEL_HD = 'grok-imagine-image-quality';

export interface ImageResult {
  url: string;
}

export async function generateImage(
  prompt: string,
  quality: 'standard' | 'hd' = 'standard',
): Promise<ImageResult> {
  const model = quality === 'hd' ? HERMES_IMAGE_MODEL_HD : HERMES_IMAGE_MODEL;
  const response = await getHermesProxyClient().images.generate({
    prompt,
    model,
    n: 1,
  });
  const url = response.data?.[0]?.url;
  if (!url) throw new Error('xAI image generation returned no URL');
  return { url };
}
