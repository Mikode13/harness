/** Every provider's reasoning efforts, the lowest first. Each provider supports some of them. */
export const effortOrder = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type Effort = (typeof effortOrder)[number];
