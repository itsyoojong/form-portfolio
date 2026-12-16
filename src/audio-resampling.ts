/** Windowed-sinc anti-alias resampling of the trailing source window.
 * Leaves the source and amplitude unchanged apart from the resampling filter.
 * Keep this kernel numerically stable for versioned acoustic reference features.
 */
export function resampleAudioTail(
  samples: Float32Array,
  sourceRate: number,
  targetRate: number,
  outputSamples: number,
): Float64Array {
  const output = new Float64Array(outputSamples);
  const ratio = sourceRate / targetRate;
  const cutoff = .45 * Math.min(1, 1 / ratio);
  const radius = Math.ceil(16 * Math.max(1, ratio));
  const start = samples.length - outputSamples * ratio;

  for (let i = 0; i < outputSamples; i++) {
    const at = start + i * ratio;
    const center = Math.floor(at);
    let sum = 0;
    let weight = 0;
    for (let j = center - radius; j <= center + radius; j++) {
      if (j < 0 || j >= samples.length) continue;
      const delta = j - at;
      if (Math.abs(delta) > radius) continue;
      const sinc = Math.abs(delta) < 1e-10
        ? 2 * cutoff
        : Math.sin(2 * Math.PI * cutoff * delta) / (Math.PI * delta);
      const windowedWeight = sinc * (.5 + .5 * Math.cos(Math.PI * delta / radius));
      sum += samples[j] * windowedWeight;
      weight += windowedWeight;
    }
    output[i] = weight ? sum / weight : 0;
  }
  return output;
}
