import React, { useEffect, useRef, useState } from "react";
import { Box, Text, measureElement, type DOMElement } from "ink";
import { C } from "../theme.js";

interface BrutalBoxProps {
  children: React.ReactNode;
  color?: string;
  shadow?: string;
  title?: string;
  width?: number;
  /** Known outer size (border included). Skips measuring; required inside <Static>. */
  fixed?: { w: number; h: number };
}

/**
 * Neubrutalist panel: thick border, hard offset shadow (right + bottom),
 * and optional window chrome (three "traffic light" dots) for the skeuomorphic touch.
 */
export function BrutalBox({ children, color = C.yellow, shadow = C.red, title, width, fixed }: BrutalBoxProps) {
  const ref = useRef<DOMElement>(null);
  const [size, setSize] = useState({ w: fixed?.w ?? 0, h: fixed?.h ?? 0 });

  useEffect(() => {
    if (fixed || !ref.current) return;
    const { width: w, height: h } = measureElement(ref.current);
    if (w !== size.w || h !== size.h) setSize({ w, h });
  });

  return (
    <Box flexDirection="column">
      <Box>
        <Box
          ref={ref}
          flexDirection="column"
          borderStyle="bold"
          borderColor={color}
          paddingX={1}
          width={width}
          flexShrink={0}
        >
          {title ? (
            <Text>
              <Text color={C.red}>●</Text> <Text color={C.yellow}>●</Text> <Text color={C.green}>●</Text>
              {"  "}
              <Text color={color} bold>
                {title}
              </Text>
            </Text>
          ) : null}
          {children}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          {Array.from({ length: Math.max(size.h - 1, 0) }, (_, i) => (
            <Text key={i} color={shadow}>
              █
            </Text>
          ))}
        </Box>
      </Box>
      <Box marginLeft={1}>
        <Text color={shadow}>{"▀".repeat(size.w)}</Text>
      </Box>
    </Box>
  );
}
