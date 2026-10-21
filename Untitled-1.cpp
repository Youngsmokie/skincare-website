/*
Program: Assignment 1
Description: This program prints personal details, a three-line message,
             and calculates the result of (12 + 8) * 2 - 5
*/

#include <iostream>
using namespace std;

int main() {
    
    // Print full name and programme
    cout << "Jerry Jeffrey Enocks" << endl;
    cout << "Computer Science" << endl;
    cout << endl;
    
    // Print a three-line message
    cout << "Welcome to C++ Programming!" << endl;
    cout << "This is my second programming assignment." << endl;
    cout << "I am excited to learn more!" << endl;
    cout << endl;
    
    // Calculate and display result
    int result = (12 + 8) * 2 - 5;
    cout << "The result of (12 + 8) * 2 - 5 is: " << result << endl;
    
    return 0;
}