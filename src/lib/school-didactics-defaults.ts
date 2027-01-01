// =============================================================================
// Paketë fillestare idempotente e Shtresës 1 (Bazat Didaktike të Përgjithshme)
// dhe Testit të Përgjithshëm Orientues (Niveli Easy) — Shkolla "Harry Fultz".
// Përdoret nga POST /api/v1/school-materials/seed-defaults (Përditësimi #45).
// =============================================================================

export type DefaultSchoolModuleDefinition = {
  sort_order: number;
  title: string;
  description: string;
  target_level: 'easy';
  material: {
    title: string;
    description: string;
    content_body: string;
    target_level: 'easy';
    is_required_for_level_up: true;
    visibility: 'published';
  };
};

export type DefaultQuizQuestionDefinition = {
  sort_order: number;
  question_type: 'single_choice' | 'true_false';
  prompt: string;
  points: number;
  explanation: string;
  options: Array<{
    label: string;
    is_correct: boolean;
    sort_order: number;
  }>;
};

export type DefaultSchoolQuizDefinition = {
  title: string;
  description: string;
  target_level: 'easy';
  is_required_for_level_up: true;
  pass_score_percent: number;
  max_attempts: number;
  cooldown_minutes: number;
  time_limit_minutes: number;
  shuffle_questions: false;
  visibility: 'published';
  questions: DefaultQuizQuestionDefinition[];
};

export const DEFAULT_SCHOOL_DIDACTIC_MODULES: DefaultSchoolModuleDefinition[] = [
  {
    sort_order: 0,
    title: 'Hyrje në Klubet e Shkollës "Harry Fultz"',
    description:
      'Rregullorja bazë e klubeve, rolet e anëtarëve, përfitimet dhe cikli 4-vjeçar Easy → Legendary.',
    target_level: 'easy',
    material: {
      title: 'Rregullorja, Përfitimet dhe Cikli 4-Vjeçar (Easy → Legendary)',
      description:
        'Udhëzues orientues për mënyrën si funksionojnë klubet, kufijtë e regjistrimit dhe avancimi me nivele.',
      target_level: 'easy',
      is_required_for_level_up: true,
      visibility: 'published',
      content_body: [
        '1. QËLLIMI DHE PËRFITIMET E KLUBEVE',
        'Klubet e Shkollës "Harry Fultz" ofrojnë hapësirë praktike për të zhvilluar aftësi teknike, kërkimore, komunikuese dhe pune në ekip në elektronikë, informatikë, mekatronikë, inteligjencë artificiale dhe sisteme smart. Pjesëmarrja e rregullt ndërton portofol real projektesh të vlerësuara dhe të certifikuara nga departamentet përkatëse.',
        '',
        '2. REGJISTRIMI, KUOTAT DHE DEPARTAMENTET',
        '• Çdo klub i përket një departamenti zyrtar (Elektronikë, Informatikë, Mekatronikë, Inteligjencë Artificiale & Sisteme Smart, ose Ndërdisiplinor / Të tjera).',
        '• Regjistrimi në klube bëhet sipas modalitetit të klubit: vetëregjistrim i lirë ose me miratim nga stafi i klubit.',
        '• Zbatohet modeli kumulativ i kuotave: nxënësi duhet të respektojë si kufirin total të shkollës (të vendosur nga sistemi ose Zyra Mësimore), ashtu edhe kufirin maksimal brenda secilit departament.',
        '• Nxënësit e pezulluar nga Zyra Mësimore nuk mund të regjistrohen në klube të reja, por ruajnë aksesin në klubet ekzistuese deri në rishikim.',
        '',
        '3. ROLET KRYESORE BRENDA KLUBIT',
        '• Mësues Primar: drejton klubin, miraton anëtarësimet, vlerëson projektet dhe miraton portat kritike.',
        '• Mësues Mentor: udhëzon ekipet teknikisht, shqyrton portat G1/G2/G4/G5 dhe konfirmon aplikimet Match.',
        '• Koordinator Klubi: nxënës i nivelit Medium+ që ndihmon me organizimin dhe lejet e deleguara nga mësuesi.',
        '• Lider Projekti: nxënës përgjegjës për koordinimin dhe dorëzimin zyrtar të projektit në ekip.',
        '• Nxënës: merr pjesë në kurrikulë, teste, projekte dhe respektimin e rregullores.',
        '',
        '4. CIKLI 4-VJEÇAR I AVANCIMIT (EASY → LEGENDARY)',
        '• Easy (Viti 1): përfundimi i Bazave Didaktike të Përgjithshme (Shtresa 1), materialeve të detyrueshme të klubit dhe testeve Easy. Kalimi Easy → Medium bëhet automatikisht kur plotësohen të gjitha kushtet.',
        '• Medium (Viti 2): realizimi i projekteve vetiake/lëndore me rrjedhë të shkurtër dhe ndërtimi i eksperiencës praktike.',
        '• Hard (Viti 3): kalimi Medium → Hard bëhet me formular motivimi të miratuar nga Mësuesi Primar. Projektet Hard ndjekin detyrimisht Manualin Zyrtar (7 Fazat, G1–G6) dhe marrin miratim departamental.',
        '• Legendary (Viti 4): projekte përmbyllëse 4-vjeçare (ose vazhdim i një projekti Hard / Match nga Katalogu Publik), me mentor të detyrueshëm dhe vlerësim nga Komisioni Vlerësues.',
        '',
        '5. RREGULLAT E SJELLJES DHE DOKUMENTIMIT',
        'Nxënësit pritet të respektojnë afatet, të mirëmbajnë pajisjet e përbashkëta, të kontribuojnë realisht në ekip dhe të dokumentojnë çdo hap të punës në platformë.',
      ].join('\n'),
    },
  },
  {
    sort_order: 1,
    title: 'Metodologjia e Realizimit të Projekteve',
    description:
      'Objektivat SMART, 7 Fazat zyrtare, portat e kontrollit G1–G6, certifikimet Alfa–Beta–Release dhe Kapitulli 3+n.',
    target_level: 'easy',
    material: {
      title: 'Objektivat SMART, 7 Fazat, Gate G1–G6 dhe Kapitulli 3+n',
      description:
        'Përmbledhje e strukturuar e Manualit Zyrtar të Projekteve të Shkollës "Harry Fultz".',
      target_level: 'easy',
      is_required_for_level_up: true,
      visibility: 'published',
      content_body: [
        '1. OBJEKTIVAT SMART',
        'Çdo projekt i suksesshëm fillon me objektiva të formuluara sipas parimit SMART:',
        '• S (Specific / Specifik): çfarë problemi konkret zgjidh projekti dhe për kë.',
        '• M (Measurable / i Matshëm): metrika reale suksesi (saktësi, shpejtësi, kosto, funksione të verifikueshme).',
        '• A (Achievable / i Arritshëm): i zbatueshëm me njohuritë, pajisjet dhe buxhetin në dispozicion.',
        '• R (Relevant / Relevant): lidhet drejtpërdrejt me drejtimin profesional dhe qëllimet e klubit.',
        '• T (Time-bound / i Kufizuar në Kohë): ka afate të qarta javore sipas planit Gantt / 4W.',
        '',
        '2. 7 FAZAT DHE 6 PORTAT E KONTROLLIT (G1–G6)',
        'Për projektet Hard (Viti 3) dhe Legendary (Viti 4), ecuria është rreptësisht sekuenciale (projektet Medium mbajnë rrjedhën e shkurtër):',
        '• Faza 1 → G1 (Miratimi i Temës / Propozimi SMART): miratohet nga Mësuesi Mentor ose Mësuesi Primar.',
        '• Faza 2 → G2 (Miratimi i Planit / Gantt & 4W): miratohet nga Mësuesi Mentor ose Mësuesi Primar.',
        '• Faza 3 → G3 (Miratimi Teknik / Arkitektura): kërkon certifikimin FAZA ALFA dhe miratohet nga Mësuesi Primar ose Shefi i Departamentit.',
        '• Faza 4 → G4 (Kontrolli i Progresit / Implementimi): miratohet nga Mësuesi Mentor ose Mësuesi Primar.',
        '• Faza 5 → G5 (Miratimi i Testimit / Prototipi): kërkon certifikimin FAZA BETA dhe miratohet nga Mësuesi Mentor ose Mësuesi Primar.',
        '• Faza 6 → G6 (Integrimi & Gatishmëria për Dorëzim): kërkon certifikimin RELEASE dhe miratohet nga Mësuesi Primar.',
        '• Faza 7: Dorëzimi Final zyrtar dhe paraqitja para Komisionit Vlerësues.',
        '',
        '3. REGJISTRI JAVOR "DI – BËN – REKLAMON"',
        'Çdo javë, nxënësi dokumenton progresin mbi tre shtylla: Çfarë Di (baza teorike e përvetësuar), Çfarë Bën (zbatimi praktik dhe testimi) dhe Çfarë Reklamon (demonstrimi/prezantimi i rezultatit), bashkë me pengesat e hasura.',
        '',
        '4. KAPITULLI INDIVIDUAL 3+n DHE DEKLARATA E AUTORËSISË',
        'Dosja zyrtare e projektit ndjek strukturën 3+n: 3 kapituj të përbashkët të projektit dhe n kapituj individualë (një për secilin anëtar nxënës n të ekipit). Secili nxënës përshkruan rolin, objektivat personale, zbatimin, zgjidhjen e problemeve, testimet, referencat APA dhe pranon detyrimisht Deklaratën e Autorësisë përpara dorëzimit final.',
        '',
        '5. VLERËSIMI I DYFISHTË NGA KOMISIONI',
        'Komisioni Vlerësues (min. 2 anëtarë, ku 1 Kryetar) jep dy vlerësime (0–100 pikë / nota 4–10): Komponentin A (cilësia e projektit si tërësi) dhe Komponentin B (kontributi dhe mbrojtja individuale e secilit nxënës).',
      ].join('\n'),
    },
  },
  {
    sort_order: 2,
    title: 'Siguria në Laborator & Etika Akademike',
    description:
      'Rregullat e sigurisë për CNC, Printer 3D dhe elektronikë, rezervimet e pajisjeve dhe etika akademike / përdorimi i AI.',
    target_level: 'easy',
    material: {
      title: 'Siguria në Laborator (CNC, Printer 3D, Pajisje) & Etika Akademike / AI',
      description:
        'Standardet e detyrueshme të sigurisë fizike në punë, mirëmbajtjes së inventarit dhe integritetit akademik.',
      target_level: 'easy',
      is_required_for_level_up: true,
      visibility: 'published',
      content_body: [
        '1. SIGURIA NË LABORATOR (CNC, PRINTER 3D, ELEKTRONIKË)',
        '• Asnjë nxënës nuk lejohet të operojë makineri CNC, printerë 3D, saldatriçe ose vegla elektrike pa trajnim paraprak sigurie dhe mbikëqyrje/dijeni të mësuesit.',
        '• Përdorni gjithmonë pajisjet e mbrojtjes personale (syze sigurie gjatë punës me CNC/prerje/saldim, doreza termike për pjesë të nxehta të printerit 3D dhe ventilim të duhur).',
        '• Kontrolloni kabllot, butonat e ndalimit emergjent (E-Stop) dhe zonën e punës përpara ndezjes së pajisjes; mbajini flokët e gjata të lidhura dhe mos mbani rroba ose aksesorë të lirshëm.',
        '• Mos lini asnjëherë një printer 3D, CNC ose saldatriçe në punë pa u siguruar për rregullat e monitorimit dhe fikjen e sigurt në përfundim.',
        '',
        '2. REZERVIMI, DORËZIMI DHE RAPORTIMI I DEFEKTEVE',
        '• Përdorimi i pajisjeve të klubit bëhet përmes modulit të rezervimit me orar (miratohet nga stafi i klubit).',
        '• Pas përfundimit, pajisja kthehet e pastër dhe shënohet gjendja reale teknike (Funksionale, Kërkon mirëmbajtje ose Jashtë shërbimit).',
        '• Çdo dëmtim, anomali, zhurmë e pazakontë ose incident i vogël raportohet MENJËHERË te Mësuesi Primar ose Mentori — nuk fshihet dhe nuk tentohet riparim i paautorizuar.',
        '',
        '3. ETIKA AKADEMIKE DHE ANTI-PLAGJIATURA',
        '• Çdo kod, skemë, tekst, foto ose të dhënë e huazuar nga burime të jashtme duhet të citohet saktë sipas formatit APA në kapitullin përkatës.',
        '• Kopjimi i projekteve të tjera, dorëzimi i punës së huaj si e jotja ose falsifikimi i rezultateve të testimit përbën shkelje të rëndë të rregullores dhe sjell refuzimin e projektit.',
        '• Deklarata e Autorësisë në Kapitullin Individual 3+n është zotim formal se puna e paraqitur pasqyron kontributin tuaj real.',
        '',
        '4. PËRDORIMI I PËRGJEGJSHËM I INTELIGJENCËS ARTIFICIALE (AI)',
        '• Mjetet AI mund të përdoren si ndihmë për të kuptuar koncepte, për të shqyrtuar ide ose për të korrigjuar gabime gjuhësore/teknike — por jo për të zëvendësuar të mësuarit dhe zbatimin tuaj.',
        '• Kur përdorni AI në një pjesë të dokumentacionit ose kodit, jeni të detyruar ta deklaroni transparencën (çfarë mjeti dhe për çfarë ndihme), ta verifikoni teknikisht rezultatin dhe të jeni në gjendje ta shpjegoni plotësisht para Komisionit ("Di – Bën – Reklamon").',
        '• Ndalohet rreptësisht të futni të dhëna personale të nxënësve/stafit ose fjalëkalime/kredenciale të shkollës në shërbime publike AI.',
      ].join('\n'),
    },
  },
];

export const DEFAULT_SCHOOL_EASY_QUIZ: DefaultSchoolQuizDefinition = {
  title: 'Testi i Përgjithshëm Orientues (Niveli Easy)',
  description:
    'Test bazë i detyrueshëm mbi rregulloren e klubeve, metodologjinë e projekteve (SMART, G1–G6, 3+n), sigurinë në laborator dhe etikën akademike / AI.',
  target_level: 'easy',
  is_required_for_level_up: true,
  pass_score_percent: 70,
  max_attempts: 3,
  cooldown_minutes: 30,
  time_limit_minutes: 15,
  shuffle_questions: false,
  visibility: 'published',
  questions: [
    {
      sort_order: 0,
      question_type: 'single_choice',
      prompt:
        'Cili është rendi i saktë i ciklit 4-vjeçar të avancimit në klubet e Shkollës "Harry Fultz"?',
      points: 1,
      explanation:
        'Avancimi 4-vjeçar nis nga Easy (Viti 1: bazat dhe testet) → Medium (Viti 2: projekte lëndore) → Hard (Viti 3: projekte shkollore me G1–G6) → Legendary (Viti 4: projekte përmbyllëse me mentor dhe Komision).',
      options: [
        { label: 'Easy → Medium → Hard → Legendary', is_correct: true, sort_order: 0 },
        { label: 'Medium → Easy → Legendary → Hard', is_correct: false, sort_order: 1 },
        { label: 'Basic → Intermediate → Master', is_correct: false, sort_order: 2 },
        { label: 'Easy → Hard → Medium → Legendary', is_correct: false, sort_order: 3 },
      ],
    },
    {
      sort_order: 1,
      question_type: 'single_choice',
      prompt:
        'Për cilat nivele projektesh zbatohen detyrimisht 7 Fazat dhe 6 Portat e kontrollit (G1–G6)?',
      points: 1,
      explanation:
        'Manuali Zyrtar me 7 Faza, G1–G6, formularët Alfa–Beta–Release, Kapitullin 3+n dhe Komisionin Vlerësues zbatohet detyrimisht për projektet Hard (Viti 3) dhe Legendary (Viti 4), ndërsa projektet Medium mbajnë rrjedhën e shkurtër.',
      options: [
        { label: 'Vetëm për projektet Medium (Viti 2)', is_correct: false, sort_order: 0 },
        { label: 'Vetëm për projektet Hard (Viti 3) dhe Legendary (Viti 4)', is_correct: true, sort_order: 1 },
        { label: 'Vetëm për projektet individuale pa mentor', is_correct: false, sort_order: 2 },
        { label: 'Nuk zbatohen për asnjë klub teknik', is_correct: false, sort_order: 3 },
      ],
    },
    {
      sort_order: 2,
      question_type: 'single_choice',
      prompt:
        'Cilët formularë digjitalë të certifikimit lidhen drejtpërdrejt me portat G3, G5 dhe G6?',
      points: 1,
      explanation:
        'Sipas Kreut V të Manualit Zyrtar: G3 (Miratimi Teknik/Arkitektura) lidhet me FAZA ALFA, G5 (Testimi/Prototipi) lidhet me FAZA BETA dhe G6 (Dorëzimi Final) lidhet me formularin RELEASE.',
      options: [
        { label: 'G3 ↔ Beta, G5 ↔ Alfa, G6 ↔ Release', is_correct: false, sort_order: 0 },
        { label: 'G3 ↔ Alfa, G5 ↔ Beta, G6 ↔ Release', is_correct: true, sort_order: 1 },
        { label: 'G3 ↔ Draft, G5 ↔ Release, G6 ↔ Alfa', is_correct: false, sort_order: 2 },
        { label: 'Të tre formularët plotësohen vetëm pas Komisionit', is_correct: false, sort_order: 3 },
      ],
    },
    {
      sort_order: 3,
      question_type: 'true_false',
      prompt:
        'Një nxënës mund të përdorë makinerinë CNC ose Printerin 3D pa rezervim, pa trajnim sigurie dhe pa dijeninë e mësuesit, me kusht që ta kthejë pajisjen në të njëjtin vend.',
      points: 1,
      explanation:
        'E gabuar. Përdorimi i pajisjeve të laboratorit kërkon trajnim sigurie, respektim të mjeteve mbrojtëse (PPE), rezervim me orar të miratuar, dijeni/mbikëqyrje të stafit dhe raportim të menjëhershëm të çdo defekti.',
      options: [
        { label: 'E vërtetë', is_correct: false, sort_order: 0 },
        { label: 'E gabuar', is_correct: true, sort_order: 1 },
      ],
    },
    {
      sort_order: 4,
      question_type: 'single_choice',
      prompt:
        'Çfarë përfshin struktura "Kapitulli Individual 3+n" dhe përdorimi etik i AI në një projekt?',
      points: 1,
      explanation:
        'Struktura 3+n përmban 3 kapituj të përbashkët të projektit + n kapituj individualë (një për çdo nxënës), secili me Deklaratën e Autorësisë, referenca APA dhe deklarim transparent nëse është përdorur ndihmë nga AI.',
      options: [
        {
          label: '3 kapituj të përbashkët + n kapituj individualë (nga 1 për çdo nxënës) me Deklaratën e Autorësisë, citime APA dhe deklarim transparent të AI',
          is_correct: true,
          sort_order: 0,
        },
        {
          label: 'Vetëm 1 dokument të kopjuar nga interneti ku shkruhet emri i liderit të ekipit',
          is_correct: false,
          sort_order: 1,
        },
        {
          label: '3 projekte të ndryshme të gjeneruara tërësisht nga AI pa verifikim dhe pa citime',
          is_correct: false,
          sort_order: 2,
        },
        {
          label: 'Kapitull që plotësohet nga mësuesi në vend të nxënësve të ekipit',
          is_correct: false,
          sort_order: 3,
        },
      ],
    },
  ],
};
