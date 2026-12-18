export const CLE_INSTITUTES = [
    {
        id: 1,
        code: 'DEGREE_COLLEGE',
        name: "CLE Society's Degree College, Chikodi",
        subtitle: 'Undergraduate Degree Wing • Chikodi Campus'
    },
    {
        id: 2,
        code: 'HIGH_SCHOOL',
        name: "CLE Society's High School",
        subtitle: 'Secondary School Wing • Chikodi Campus'
    },
    {
        id: 3,
        code: 'PU_COLLEGE',
        name: "CLE Society's PU College",
        subtitle: 'Pre-University Wing • Chikodi Campus'
    }
];

export const getInstituteNameById = (id, institutes = CLE_INSTITUTES) => {
    if (!id) return null;
    const found = (institutes || CLE_INSTITUTES).find((inst) => Number(inst.id) === Number(id));
    return found ? found.name : null;
};
