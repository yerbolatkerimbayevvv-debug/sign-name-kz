// Буквы, которые знает модель. Порядок в списке = номера классов YOLOv5 (0..6).
// Тот же порядок записан в training/train_colab.ipynb (переменная NAMES).
window.SIGN_META = {
  imgsz: 416, // размер входа модели, с ним же делается экспорт в ONNX
  letters: [
    { ru: 'Е', name: 'E' },
    { ru: 'Р', name: 'R' },
    { ru: 'Б', name: 'B' },
    { ru: 'О', name: 'O' },
    { ru: 'Л', name: 'L' },
    { ru: 'А', name: 'A' },
    { ru: 'Т', name: 'T' }
  ]
};
