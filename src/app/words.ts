/** A count with its noun: "1 pin", "2 pins". */
export const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`
