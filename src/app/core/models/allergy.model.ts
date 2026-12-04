
export interface Allergy {
  id?: string;
  name?: string;
  label?: string;
  checked?: boolean;
  severity?: 'mild' | 'moderate' | 'severe' | 'life-threatening';
}
