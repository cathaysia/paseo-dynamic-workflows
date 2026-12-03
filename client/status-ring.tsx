import type { PluginButtonIconProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Animated, AppState, Easing, Platform, View } from "react-native";
import { resolveRunningRingColor, resolveTheme } from "./theme";
import {
  STATUS_RING_HEAD_OPACITY,
  STATUS_RING_PERIOD_MS,
  STATUS_RING_STEP_MS,
  STATUS_RING_TRACK_OPACITY,
  attachWebStatusRingAnimation,
} from "./web";

export interface StatusRingProps {
  color: string;
  ringSize?: number;
  frameSize?: number;
  accessibilityLabel?: string;
}

function useStatusRingGeometry(
  color: string,
  ringSize: number,
  frameSize: number
) {
  return useMemo(() => {
    const stroke = Math.max(1.25, Math.round((ringSize / 8) * 4) / 4);
    const dotSize = Math.max(4, Math.round(ringSize * 0.5));
    const ringInset = (frameSize - ringSize) / 2;
    const dotInset = (frameSize - dotSize) / 2;
    const radius = ringSize / 2;

    return {
      frame: {
        width: frameSize,
        height: frameSize,
        position: "relative" as const,
        flexShrink: 0,
      },
      track: {
        position: "absolute" as const,
        top: ringInset,
        left: ringInset,
        width: ringSize,
        height: ringSize,
        borderRadius: radius,
        borderWidth: stroke,
        borderStyle: "solid" as const,
        borderColor: color,
        opacity: STATUS_RING_TRACK_OPACITY,
      },
      rotator: {
        position: "absolute" as const,
        top: ringInset,
        left: ringInset,
        width: ringSize,
        height: ringSize,
      },
      arc: {
        width: ringSize,
        height: ringSize,
        borderRadius: radius,
        borderWidth: stroke,
        borderStyle: "solid" as const,
        borderColor: "transparent",
        borderTopColor: color,
        opacity: STATUS_RING_HEAD_OPACITY,
      },
      centerDot: {
        position: "absolute" as const,
        top: dotInset,
        left: dotInset,
        width: dotSize,
        height: dotSize,
        borderRadius: dotSize / 2,
        backgroundColor: color,
      },
    };
  }, [color, ringSize, frameSize]);
}

function WebStatusRing({
  color,
  ringSize = 12,
  frameSize = ringSize,
  accessibilityLabel = "Running",
}: StatusRingProps) {
  const frameRef = useRef<View | null>(null);
  const rotatorRef = useRef<View | null>(null);
  const geometry = useStatusRingGeometry(color, ringSize, frameSize);

  useLayoutEffect(() => {
    const rotator: unknown = rotatorRef.current;
    const observed: unknown = frameRef.current ?? rotator;
    return attachWebStatusRingAnimation(rotator, observed);
  }, []);

  return (
    <View
      ref={frameRef}
      style={geometry.frame}
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
    >
      <View style={geometry.track} />
      <View ref={rotatorRef} style={geometry.rotator}>
        <View style={geometry.arc} />
      </View>
      <View style={geometry.centerDot} />
    </View>
  );
}

function NativeStatusRing({
  color,
  ringSize = 12,
  frameSize = ringSize,
  accessibilityLabel = "Running",
}: StatusRingProps) {
  const [elapsed] = useState(
    () => new Animated.Value(0, { useNativeDriver: true })
  );
  const geometry = useStatusRingGeometry(color, ringSize, frameSize);

  const rotationStyle = useMemo(() => {
    const initialPhaseMs = Date.now() % STATUS_RING_PERIOD_MS;
    const position = Animated.modulo(
      Animated.add(elapsed, initialPhaseMs),
      STATUS_RING_PERIOD_MS
    );
    const stepped = Animated.subtract(
      position,
      Animated.modulo(position, STATUS_RING_STEP_MS)
    );
    const rotate = stepped.interpolate({
      inputRange: [0, STATUS_RING_PERIOD_MS],
      outputRange: ["0deg", "360deg"],
    });
    return { transform: [{ rotate }] };
  }, [elapsed]);

  useLayoutEffect(() => {
    let disposed = false;
    let activeLoop: Animated.CompositeAnimation | null = null;

    const start = () => {
      if (disposed || activeLoop) return;
      elapsed.setValue(0);
      const loop = Animated.loop(
        Animated.timing(elapsed, {
          toValue: STATUS_RING_PERIOD_MS,
          duration: STATUS_RING_PERIOD_MS,
          easing: Easing.linear,
          useNativeDriver: true,
        })
      );
      loop.start();
      activeLoop = loop;
    };

    const stop = () => {
      if (!activeLoop) return;
      activeLoop.stop();
      activeLoop = null;
    };

    const sync = (state: string | undefined) => {
      if (disposed || state === "background" || state === "inactive") {
        stop();
      } else {
        start();
      }
    };

    const sub = AppState.addEventListener("change", (next) => sync(next));
    sync(AppState.currentState);

    return () => {
      disposed = true;
      sub.remove();
      stop();
    };
  }, [elapsed]);

  return (
    <View
      style={geometry.frame}
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
    >
      <View style={geometry.track} />
      <Animated.View style={[geometry.rotator, rotationStyle]}>
        <View style={geometry.arc} />
      </Animated.View>
      <View style={geometry.centerDot} />
    </View>
  );
}

/**
 * Recreates Paseo's running indicator: a solid center dot, faint circular track,
 * and rotating 90-degree arc synced across all mounted indicators.
 */
export function StatusRing(props: StatusRingProps) {
  return Platform.OS === "web" ? (
    <WebStatusRing {...props} />
  ) : (
    <NativeStatusRing {...props} />
  );
}

export function RunningPillIcon({ size, theme }: PluginButtonIconProps) {
  return (
    <StatusRing
      color={resolveRunningRingColor(theme)}
      ringSize={12}
      frameSize={size}
      accessibilityLabel="Dynamic workflow running"
    />
  );
}

export function FailedPillIcon({ size, theme }: PluginButtonIconProps) {
  const c = resolveTheme(theme).colors;
  return <Icon name="Workflow" size={size} color={c.statusDanger} />;
}
