export function buildSoundDesignGraph(scenes, durationSeconds) {
  const duration = Math.max(0.5, Number(durationSeconds) || 1);
  const fadeOutStart = Math.max(0, Number((duration - 1.8).toFixed(3)));
  const fadeOutDur = Number(Math.min(1.8, duration * 0.4).toFixed(3));

  const inputs = [
    "-f", "lavfi", "-i", `sine=frequency=82.41:sample_rate=24000:duration=${duration}`,
    "-f", "lavfi", "-i", `sine=frequency=164.81:sample_rate=24000:duration=${duration}`,
    "-f", "lavfi", "-i", `sine=frequency=246.94:sample_rate=24000:duration=${duration}`,
    "-f", "lavfi", "-i", `anoisesrc=color=pink:sample_rate=24000:duration=${duration}`,
  ];

  const filters = [
    "[1:a]aformat=channel_layouts=mono,volume=0.065[pad1]",
    "[2:a]aformat=channel_layouts=mono,volume=0.04[pad2]",
    "[3:a]aformat=channel_layouts=mono,volume=0.022[pad3]",
    "[4:a]aformat=channel_layouts=mono,lowpass=f=680,volume=0.012[air]",
    `[pad1][pad2][pad3][air]amix=inputs=4:normalize=0,lowpass=f=950,afade=t=in:st=0:d=0.8,afade=t=out:st=${fadeOutStart}:d=${fadeOutDur}[score_raw]`,
    "[0:a]aformat=channel_layouts=mono[nar_key]",
    "[score_raw][nar_key]sidechaincompress=threshold=0.035:ratio=3.5:attack=35:release=320[score_ducked]",
  ];

  const sfxCues = (Array.isArray(scenes) ? scenes : [])
    .slice(0, 12)
    .filter((scene, index) => index > 0 && Number.isFinite(scene.startSeconds) && scene.startSeconds > 0 && scene.startSeconds < duration - 0.1);

  if (!sfxCues.length) {
    filters.push(`[score_ducked]atrim=duration=${duration},asetpts=PTS-STARTPTS[out]`);
    return { inputs, filterComplex: filters.join(";"), cueCount: 0 };
  }

  let nextInputIdx = 5;
  const sfxLabels = [];
  for (const [cueIdx, scene] of sfxCues.entries()) {
    const delayMs = Math.max(0, Math.round(scene.startSeconds * 1000));
    const isCut = scene.transition === "cut";
    const sfxLabel = `sfx${cueIdx}`;
    if (isCut) {
      inputs.push("-f", "lavfi", "-i", "sine=frequency=520:sample_rate=24000:duration=0.07");
      filters.push(`[${nextInputIdx}:a]aformat=channel_layouts=mono,highpass=f=220,lowpass=f=1800,afade=t=in:st=0:d=0.008,afade=t=out:st=0.02:d=0.05,volume=0.06,adelay=${delayMs}|${delayMs}[${sfxLabel}]`);
      nextInputIdx += 1;
    } else {
      inputs.push("-f", "lavfi", "-i", "anoisesrc=color=pink:sample_rate=24000:duration=0.34");
      inputs.push("-f", "lavfi", "-i", "sine=frequency=96:sample_rate=24000:duration=0.22");
      const noiseIdx = nextInputIdx;
      const thumpIdx = nextInputIdx + 1;
      nextInputIdx += 2;
      filters.push(
        `[${noiseIdx}:a]aformat=channel_layouts=mono,bandpass=f=520:width_type=h:w=380,afade=t=in:st=0:d=0.14,afade=t=out:st=0.16:d=0.18,volume=0.085[${sfxLabel}_n]`,
        `[${thumpIdx}:a]aformat=channel_layouts=mono,lowpass=f=180,afade=t=in:st=0:d=0.015,afade=t=out:st=0.05:d=0.17,volume=0.09[${sfxLabel}_t]`,
        `[${sfxLabel}_n][${sfxLabel}_t]amix=inputs=2:normalize=0,adelay=${delayMs}|${delayMs}[${sfxLabel}]`,
      );
    }
    sfxLabels.push(`[${sfxLabel}]`);
  }

  filters.push(`[score_ducked]${sfxLabels.join("")}amix=inputs=${sfxLabels.length + 1}:duration=first:normalize=0,atrim=duration=${duration},asetpts=PTS-STARTPTS[out]`);
  return { inputs, filterComplex: filters.join(";"), cueCount: sfxCues.length };
}

export async function generateSoundDesignBed({ scenes, narrationPath, musicPath, durationSeconds, runCommand }) {
  const { inputs, filterComplex, cueCount } = buildSoundDesignGraph(scenes, durationSeconds);
  await runCommand("ffmpeg", [
    "-hide_banner", "-y",
    "-i", narrationPath,
    ...inputs,
    "-filter_complex", filterComplex,
    "-map", "[out]",
    "-c:a", "pcm_s16le",
    musicPath,
  ]);
  return { cueCount };
}
