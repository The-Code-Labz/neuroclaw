import readline from 'readline';

export function askConfirm(question: string, rl: readline.Interface): Promise<boolean> {
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      resolve(answer.trim().toLowerCase() === 'y');
    });
  });
}
