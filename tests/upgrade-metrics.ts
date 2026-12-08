// The boundary's upgrade metrics as tests read them: a registry that also
// keeps each gauge's peak, and named readers over it.

import { MetricsRegistry } from "../src/debug/metrics";
import { UPGRADE_METRICS } from "../src/server/media-http-boundary";

/** A registry that also records the highest value each gauge reached. */
export class PeakMetrics extends MetricsRegistry {
  private readonly peaks = new Map<string, number>();
  override inc(name: string, delta = 1): void {
    super.inc(name, delta); this.peaks.set(name, Math.max(this.peak(name), this.get(name)));
  }
  /** The highest value `name` has reached (0 if never set). */
  peak(name: string): number { return this.peaks.get(name) ?? 0; }
  /** Starts `name`'s peak again from its current value, so a test can see
   * what one request raises it to. */
  resetPeak(name: string): void { this.peaks.set(name, this.get(name)); }
}

/** The boundary's upgrade gauges: bytes and client EOFs held for upgrades
 * awaiting their final answer, bytes of unfinished answer header blocks, and
 * upgrades paused for a slow client, and connections retiring. */
export function upgradeMetricReaders(metrics: PeakMetrics) {
  return {
    heldBytes: () => metrics.get(UPGRADE_METRICS.heldBytes),
    heldEnds: () => metrics.get(UPGRADE_METRICS.heldEnds),
    peakHeldEnds: () => metrics.peak(UPGRADE_METRICS.heldEnds),
    peakHeldBytes: () => metrics.peak(UPGRADE_METRICS.heldBytes),
    backpressure: () => metrics.get(UPGRADE_METRICS.backpressure),
    peakBackpressure: () => metrics.peak(UPGRADE_METRICS.backpressure),
    answerHead: () => metrics.get(UPGRADE_METRICS.answerHeadBytes),
    peakAnswerHead: () => metrics.peak(UPGRADE_METRICS.answerHeadBytes),
    answerBytes: () => metrics.get(UPGRADE_METRICS.answerBytes),
    retiring: () => metrics.get(UPGRADE_METRICS.retiring),
    /** The most connections retiring at once: whether retirement started,
     * even if the connection has been destroyed since. */
    peakRetiring: () => metrics.peak(UPGRADE_METRICS.retiring),
    discardedBytes: () => metrics.get(UPGRADE_METRICS.discardedBytes),
  };
}
