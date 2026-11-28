import { create } from 'zustand';
import { onCLS, onFCP, onINP, onLCP, onTTFB, type Metric } from 'web-vitals';

/**
 * Real-user Core Web Vitals, measured in this browser session with Google's web-vitals library
 * and shown in the System panel. Nothing is sent anywhere.
 */
interface VitalsState {
  metrics: Partial<Record<Metric['name'], { value: number; rating: Metric['rating'] }>>;
}
export const useVitals = create<VitalsState>(() => ({ metrics: {} }));

export function startVitals() {
  const report = (m: Metric) => useVitals.setState((s) => ({ metrics: { ...s.metrics, [m.name]: { value: m.value, rating: m.rating } } }));
  onLCP(report, { reportAllChanges: true });
  onINP(report, { reportAllChanges: true });
  onCLS(report, { reportAllChanges: true });
  onFCP(report);
  onTTFB(report);
}
