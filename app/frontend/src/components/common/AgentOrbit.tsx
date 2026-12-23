const NODES = [
  { id: 'research', label: '调研', x: 62, y: 50, accent: '#2563A8' },
  { id: 'writer', label: '写作', x: 218, y: 50, accent: '#8A5A2B' },
  { id: 'coder', label: '编码', x: 218, y: 176, accent: '#2F7D5B' },
  { id: 'reviewer', label: '评审', x: 62, y: 176, accent: '#6B4FA3' },
];

/** Inline hero illustration: a lead orchestrator orbited by its four sub-agents. */
export function AgentOrbit({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 280 226"
      role="img"
      aria-label="主控调度 Agent 与调研、写作、编码、评审四个子 Agent 的协作示意图"
      className={className}
    >
      <defs>
        <radialGradient id="orbit-glow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.95" />
          <stop offset="70%" stopColor="#F6F1E9" stopOpacity="0.6" />
          <stop offset="100%" stopColor="#F6F1E9" stopOpacity="0" />
        </radialGradient>
      </defs>

      <circle cx="140" cy="113" r="112" fill="url(#orbit-glow)" />

      <g className="orbit-ring">
        <circle
          cx="140"
          cy="113"
          r="92"
          fill="none"
          stroke="#D9D2C6"
          strokeWidth="1.25"
          strokeDasharray="2 8"
          strokeLinecap="round"
        />
      </g>
      <circle cx="140" cy="113" r="58" fill="none" stroke="#E8E2D8" strokeWidth="1.25" />

      {NODES.map((n) => (
        <line
          key={`line-${n.id}`}
          x1="140"
          y1="113"
          x2={n.x}
          y2={n.y}
          stroke="#D9D2C6"
          strokeWidth="1.25"
          strokeDasharray="3 5"
        />
      ))}

      <circle cx="140" cy="113" r="40" fill="#C8322B" opacity="0.1" />
      <circle cx="140" cy="113" r="32" fill="#C8322B" />
      <text
        x="140"
        y="117.5"
        textAnchor="middle"
        fontSize="12.5"
        fontWeight="700"
        fill="#FFFFFF"
        letterSpacing="0.5"
      >
        主控
      </text>

      {NODES.map((n) => (
        <g key={n.id}>
          <circle cx={n.x} cy={n.y} r="25" fill="#FFFFFF" stroke={n.accent} strokeWidth="1.5" />
          <text
            x={n.x}
            y={n.y + 4}
            textAnchor="middle"
            fontSize="11"
            fontWeight="700"
            fill={n.accent}
            letterSpacing="0.5"
          >
            {n.label}
          </text>
          <circle cx={n.x + 18} cy={n.y + 18} r="5" fill="#2C8C5E" stroke="#FFFFFF" strokeWidth="1.5" />
        </g>
      ))}

      <circle cx="94" cy="32" r="2.2" fill="#E3B8A6" />
      <circle cx="236" cy="130" r="2.4" fill="#C9D8EA" />
      <circle cx="40" cy="128" r="2" fill="#E6D6C2" />
      <circle cx="136" cy="16" r="1.8" fill="#D9D2C6" />
    </svg>
  );
}
