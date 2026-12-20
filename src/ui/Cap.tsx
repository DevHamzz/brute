import React from "react";
import { Text } from "ink";
import { C, currentTheme } from "../theme.js";

interface CapProps {
  label: string;
  bg: string;
  /** Darker shade used for the pressed-in right edge (the skeuomorphic bevel). */
  edge: string;
  fg?: string;
}

/** A little physical keycap: rounded left, lit face, dark bevel on the right. */
export function Cap({ label, bg, edge, fg = C.black }: CapProps) {
  const pill = currentTheme().skeuo; // skeuomorphic skin: rounded pill keys
  return (
    <Text>
      <Text color={bg}>{pill ? "◖" : "▐"}</Text>
      <Text backgroundColor={bg} color={fg} bold>
        {` ${label} `}
      </Text>
      <Text color={pill ? bg : edge}>{pill ? "◗" : "▌"}</Text>
    </Text>
  );
}

export const YouCap = () => <Cap label="YOU" bg={C.yellow} edge={C.yellowDark} />;
export const BruteCap = () => <Cap label="BRUTE" bg={C.blue} edge={C.blueDark} fg={C.paper} />;
export const ToolCap = () => <Cap label="TOOL" bg={C.green} edge={C.greenDark} fg={C.paper} />;
export const ErrCap = () => <Cap label="ERR" bg={C.red} edge={C.redDark} fg={C.paper} />;
export const WaCap = () => <Cap label="WA" bg={C.green} edge={C.greenDark} fg={C.paper} />;
export const InfoCap = () => <Cap label="INFO" bg={C.paper} edge={C.dim} />;
export const PhoneCap = () => <Cap label="PHONE" bg={C.paper} edge={C.dim} />;
export const JobCap = () => <Cap label="JOB" bg={C.red} edge={C.redDark} fg={C.paper} />;
