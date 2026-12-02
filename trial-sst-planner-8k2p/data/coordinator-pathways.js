// Add coordinator-supplied pathway objects here after the course team reviews them.
// Each entry is the complete JSON object downloaded from the planner's pathway editor.
window.UNE_COORDINATOR_PATHWAYS = [
  {
    format: "une-coordinator-pathway/v1",
    handbookYear: 2027,
    title: "Ideal Full-Time Progression (BCEP Pathway)",
    author: "Samantha Birse",
    audience:
      "Full-time Trimester 1 commencing BEXSS students intending to enrol in BCEP after graduating. Recommends EXSC341, EXSC342 & EXSC343 as the 3 Listed units (swappable if not pursuing BCEP), groups Sydney intensives in Y2 T2, and keeps Y3 T1 lighter (3 units) during the 140-hour EXSC322 placement.",
    preparedOn: "2026-12-02",
    datasetSha256: "2efcb95baf13ff8f2c850ad295f0896a8e408f5d19578893b7039526f6dcb12f",
    datasetAssembledAt: "2026-11-20T10:01:22Z",
    plan: {
      courseCode: "BEXSS",
      admissionRule: "",
      aosStructure: "none",
      selectedMajors: [],
      selectedMinor: "",
      dynamicAosSelections: {},
      commencingTrimester: 1,
      studyLoad: "Full-time",
      preferredMode: "Online",
      t3Strategy: "spread",
      years: [
        {
          id: "path-year-1",
          yearNum: 1,
          year: 2027,
          name: "Year 1 (2027)",
          trimesters: {
            1: [
              { id: "path-1-1-1", type: "unit", code: "ANAT110" },
              { id: "path-1-1-2", type: "unit", code: "PSIO110" },
              { id: "path-1-1-3", type: "unit", code: "EXSC120" },
            ],
            2: [
              { id: "path-1-2-1", type: "unit", code: "ANAT120" },
              { id: "path-1-2-2", type: "unit", code: "PSIO120" },
              { id: "path-1-2-3", type: "unit", code: "EXSC101" },
            ],
            3: [
              { id: "path-1-3-1", type: "unit", code: "PSYC101" },
              { id: "path-1-3-2", type: "unit", code: "NUTR110" },
            ],
          },
        },
        {
          id: "path-year-2",
          yearNum: 2,
          year: 2028,
          name: "Year 2 (2028)",
          trimesters: {
            1: [
              { id: "path-2-1-1", type: "unit", code: "EXSC210" },
              { id: "path-2-1-2", type: "unit", code: "EXSC220" },
              { id: "path-2-1-3", type: "unit", code: "EXSC360" },
              { id: "path-2-1-4", type: "unit", code: "PSYC308" },
            ],
            2: [
              { id: "path-2-2-1", type: "unit", code: "EXSC260" },
              { id: "path-2-2-2", type: "unit", code: "EXSC239" },
              { id: "path-2-2-3", type: "unit", code: "EXSC370" },
            ],
            3: [
              { id: "path-2-3-1", type: "unit", code: "STAT100" },
              { id: "path-2-3-2", type: "unit", code: "EXSC230" },
            ],
          },
        },
        {
          id: "path-year-3",
          yearNum: 3,
          year: 2029,
          name: "Year 3 (2029)",
          trimesters: {
            1: [
              { id: "path-3-1-1", type: "unit", code: "EXSC335" },
              { id: "path-3-1-2", type: "unit", code: "EXSC322" },
              { id: "path-3-1-3", type: "unit", code: "EXSC310" },
            ],
            2: [
              { id: "path-3-2-1", type: "unit", code: "EXSC340" },
              { id: "path-3-2-2", type: "unit", code: "EXSC341" },
              { id: "path-3-2-3", type: "unit", code: "EXSC342" },
              { id: "path-3-2-4", type: "unit", code: "EXSC343" },
            ],
            3: [],
          },
        },
      ],
    },
  },
];
