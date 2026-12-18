import React from "react";
import { Box, Text } from "ink";
import { C } from "../theme.js";
import { BrutalBox } from "./BrutalBox.js";
import { Cap } from "./Cap.js";

const ART = [
  "██████╗ ██████╗ ██╗   ██╗████████╗███████╗",
  "██╔══██╗██╔══██╗██║   ██║╚══██╔══╝██╔════╝",
  "██████╔╝██████╔╝██║   ██║   ██║   █████╗  ",
  "██╔══██╗██╔══██╗██║   ██║   ██║   ██╔══╝  ",
  "██████╔╝██║  ██║╚██████╔╝   ██║   ███████╗",
  "╚═════╝ ╚═╝  ╚═╝ ╚═════╝    ╚═╝   ╚══════╝",
];

const ART_W = Math.max(...ART.map((l) => l.length));
// inner width + paddingX(2) + border(2); inner height = art + subtitle row, + border(2)
const OUTER = { w: ART_W + 4, h: ART.length + 1 + 2 };

export function Banner({ model, provider }: { model: string; provider: string }) {
  return (
    <Box marginBottom={1}>
      <BrutalBox color={C.yellow} shadow={C.red} width={OUTER.w} fixed={OUTER}>
        {ART.map((line, i) => (
          <Text key={i} color={C.yellow} bold>
            {line}
          </Text>
        ))}
        <Text>
          <Cap label="AGENT" bg={C.red} edge={C.redDark} fg={C.paper} />
          <Text color={C.paper}> {provider} · {model}</Text>
        </Text>
      </BrutalBox>
    </Box>
  );
}
